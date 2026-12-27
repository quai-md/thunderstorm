import {
	ApiException,
	arrayToMap,
	BadImplementationException,
	currentTimeMillis,
	Dispatcher,
	Minute,
	MimeType_json,
	Module,
	MUSTNeverHappenException,
	RuntimeModules,
	TypedMap
} from '@nu-art/ts-common';
import {ModuleBE_Firebase} from '@nu-art/firebase-backend';
import {addRoutes} from '../ModuleBE_APIs.js';
import {createBodyServerApi, createQueryServerApi} from '../../core/typed-api.js';
import {
	ApiDef,
	ApiDef_SyncEnv,
	ApiModule,
	BodyApi,
	Const_SyncEnv_ChunkSize,
	Request_CreateBackup,
	resolveDeltaQueryFlag,
	DBModuleType,
	FetchBackupDoc,
	HeaderKey_Authorization,
	HeaderKey_ContentType,
	HttpMethod,
	QueryApi,
	Request_FetchFirebaseBackup,
	Request_FetchFromEnv,
	Request_GetLatestBackupDelta,
	Request_GetMetadata,
	Request_SyncLatestFromEnv,
	Response_BackupDocs,
	Response_FetchBackupMetadata,
	Response_GetLatestBackupDelta,
	Response_GetSyncableCollections,
	Response_SyncFromEnv,
	SyncEnv_DeletedDocRef,
	SyncEnvDeltaSummary
} from '@nu-art/thunderstorm-shared';
import {AxiosHttpModule} from '../http/AxiosHttpModule.js';
import {MemKey_HttpRequest} from '../server/consts.js';
import {ModuleBE_BaseApi_Class} from '../db-api-gen/ModuleBE_BaseApi.js';
import {Storm} from '../../core/Storm.js';
import {ModuleBE_BackupDocDB} from '../../_entity/backup-doc/index.js';
import {ModuleBE_SyncManager} from '../sync-manager/ModuleBE_SyncManager.js';
import {ModuleBE_BaseDB} from '../db-api-gen/ModuleBE_BaseDB.js';
import {SyncEnvBackupRowIndex, SyncEnvDeltaSummaryBuilder, SyncEnvLocalNewerTracker, SyncEnv_LocalNewerMap} from './sync-env-delta.js';
import {Readable, Transform, Writable} from 'stream';
import {firestore} from 'firebase-admin';
import {HttpCodes} from '@nu-art/ts-common/core/exceptions/http-codes';


type Config = {
	urlMap: TypedMap<string>
	sessionMap: TypedMap<TypedMap<string>>,
	maxBatch: number
	shouldBackupBeforeSync?: boolean;
	allowCleanSync?: boolean;
	allowSyncEnv?: boolean;
	allowedEnvsToSyncFrom?: string[]
	/** dbKeys this env is allowed to pull. Backend owns the list; FE queries it. */
	syncableCollections?: string[]
}

/**
 * Per source-env sync watermark. `backupTimestamp` is the source backup's own timestamp that was last
 * applied locally — the next delta only upserts docs whose `__updated` exceeds it. `syncTimestamp` is
 * when that apply ran locally (diagnostics only).
 */
type EnvSyncIndicator = { backupTimestamp: number, syncTimestamp: number };

export interface OnSyncEnvCompleted {
	__onSyncEnvCompleted: (env: string, baseUrl: string, requiredHeaders: TypedMap<string>) => void;
}

const dispatch_OnSyncEnvCompleted = new Dispatcher<OnSyncEnvCompleted, '__onSyncEnvCompleted'>(
	'__onSyncEnvCompleted');

class ModuleBE_SyncEnv_Class
	extends Module<Config> {

	constructor() {
		super();
		this.setDefaultConfig({maxBatch: 500});
	}

	init() {
		super.init();
		addRoutes([
			createBodyServerApi(ApiDef_SyncEnv.vv1.syncToEnv, this.pushToEnv),
			createBodyServerApi(ApiDef_SyncEnv.vv1.syncFromEnvBackup, this.syncFromEnvBackup),
			createBodyServerApi(ApiDef_SyncEnv.vv1.getLatestBackupDelta, this.getLatestBackupDelta),
			createBodyServerApi(ApiDef_SyncEnv.vv1.syncLatestFromEnv, this.syncLatestFromEnv),
			createQueryServerApi(ApiDef_SyncEnv.vv1.getSyncableCollections, this.getSyncableCollections),
			createQueryServerApi(ApiDef_SyncEnv.vv1.getLatestBackup, this.getLatestBackupId),
			createQueryServerApi(ApiDef_SyncEnv.vv1.createBackup, this.createBackup),
			createQueryServerApi(ApiDef_SyncEnv.vv1.fetchBackupMetadata, this.fetchBackupMetadata),
			createQueryServerApi(ApiDef_SyncEnv.vv1.syncFirebaseFromBackup, this.syncFirebaseFromBackup),
		]);
	}

	fetchBackupMetadata = async (queryParams: Request_GetMetadata): Promise<Response_FetchBackupMetadata> => {
		const backupInfo = await this.getBackupInfo(queryParams);

		if (!backupInfo)
			throw new ApiException(404, 'backup file not found');

		if (!backupInfo.metadata)
			throw new ApiException(404, 'No metadata found on this backup');

		return {
			...backupInfo.metadata,
			remoteCollectionNames: (RuntimeModules()
				.filter<ModuleBE_BaseDB<any>>((module: DBModuleType) => !!module.dbDef?.dbKey)).map(_module => _module.dbDef.dbKey)
		};
	};

	async pushToEnv(body: {
		env: 'dev' | 'prod',
		moduleName: string,
		items: any[]
	}) {
		const remoteUrls = {
			dev: 'https://us-central1-shopify-manager-tool-dev.cloudfunctions.net/api',
			prod: 'https://mng.be.petitfawn.com'
		};

		const url = remoteUrls[body.env];
		const sessionId = MemKey_HttpRequest.get().headers[HeaderKey_Authorization];

		const module = RuntimeModules().find<ModuleBE_BaseApi_Class<any>>((module: ApiModule) => module.dbModule?.dbDef?.dbKey === body.moduleName);

		const upsertAll = module.apiDef.v1.upsertAll;
		const response: Response_BackupDocs = await AxiosHttpModule
			.createRequest({...upsertAll, fullUrl: url + '/' + upsertAll.path, timeout: 5 * Minute})
			.setBody(body.items)
			.setUrlParams(body.items)
			.addHeader(HeaderKey_Authorization, sessionId!)
			.executeSync(true);

		console.log(response);
	}

	createBackup = async (query?: Request_CreateBackup) => {
		return ModuleBE_BackupDocDB.initiateBackup(true, undefined, resolveDeltaQueryFlag(query?.delta, true));
	};

	getLatestBackupId = async () => {
		const backups = await ModuleBE_BackupDocDB.collection.query.custom({orderBy: [{key: "__created", order: "desc"}], limit: 1});
		const latestBackup = backups[0];
		if (!latestBackup)
			throw HttpCodes._4XX.ENTITY_DOESNT_EXISTS("No backup found");

		const latestBackupId = latestBackup?._id;
		return {latestBackupId: latestBackupId};
	};

	/**
	 * Source-side feed for the fast delta sync (runs on the env being synced FROM, e.g. prod).
	 * Returns the latest backup descriptor (signed URLs to stream) plus the tombstones deleted at this
	 * source since the caller's watermark — so the consumer can both upsert and mirror deletions in one round trip.
	 */
	getLatestBackupDelta = async (body: Request_GetLatestBackupDelta): Promise<Response_GetLatestBackupDelta> => {
		const {backupInfo} = await ModuleBE_BackupDocDB.fetchLatestBackupDoc();
		const deletedDocs = await this.collectDeletedDocsSince(body.selectedModules, body.sinceTimestamp);
		this.logInfo(`getLatestBackupDelta — backup ${backupInfo._id}, ts ${backupInfo.metadata?.timestamp}, deletedDocs: ${deletedDocs.length}`);
		return {backupInfo, deletedDocs};
	};

	/** Gathers source tombstones newer than the watermark across the selected modules. Watermark 0/undefined → no scan. */
	private collectDeletedDocsSince = async (selectedModules: string[], sinceTimestamp?: number): Promise<SyncEnv_DeletedDocRef[]> => {
		if (!sinceTimestamp || sinceTimestamp <= 0)
			return [];

		const perModule = await Promise.all(selectedModules.map(async dbKey => {
			const deleted = await ModuleBE_SyncManager.queryDeleted(dbKey, {where: {__updated: {$gte: sinceTimestamp}}});
			return deleted.map(item => ({__collectionName: item.__collectionName, __docId: item.__docId, __updated: item.__updated}));
		}));
		return perModule.flat();
	};

	getSyncableCollections = async (): Promise<Response_GetSyncableCollections> => {
		return {collections: this.requireSyncableCollections()};
	};

	private currentEnv = () => Storm.getInstance().getEnvironment().toLowerCase();

	private requireSyncableCollections = (): string[] => {
		const collections = this.config.syncableCollections;
		if (!collections?.length)
			throw new MUSTNeverHappenException(`SyncEnv.syncableCollections is not configured on this env.`);

		return collections;
	};

	private resolveSelectedModules = (requested: string[]): string[] => {
		const allowed = this.requireSyncableCollections();
		if (!requested.length)
			throw new BadImplementationException('selectedModules must be provided.');

		const unknown = requested.filter(dbKey => !allowed.includes(dbKey));
		if (unknown.length)
			throw new BadImplementationException(`Collections not syncable: ${unknown.join(', ')}`);

		return requested;
	};

	private assertCanSyncIntoThisEnv = (sourceEnv: string, rejectOnProd: boolean) => {
		if (!this.config.allowSyncEnv)
			throw new MUSTNeverHappenException(`SyncEnv is disabled on this env- to sync into this env, add 'allowSyncEnv: true'.`);

		if (rejectOnProd && this.currentEnv() === 'prod')
			throw new MUSTNeverHappenException('Fast sync is disabled on prod.');

		if (this.currentEnv() === 'prod' && sourceEnv.toLowerCase() !== 'prod')
			throw new MUSTNeverHappenException('MUST NEVER SYNC ENV THAT IS NOT PROD TO PROD!!');

		if (this.config.allowedEnvsToSyncFrom && !this.config.allowedEnvsToSyncFrom.includes(sourceEnv))
			throw new MUSTNeverHappenException(`Env ${this.currentEnv()} doesn't have env ${sourceEnv} in it's allowedEnvsToSyncFrom list.`);
	};

	/**
	 * Local-only trigger (the "fast sync" button / ATS action). Reads the per-env watermark, asks the source env's
	 * {@link getLatestBackupDelta} for its latest backup + tombstones-since-watermark, applies the change-tracked
	 * delta locally (including local-newer revert / local-only delete), then advances the watermark.
	 * Fails fast if the source env does not expose the delta API (it must be deployed there first).
	 */
	syncLatestFromEnv = async (body: Request_SyncLatestFromEnv): Promise<Response_SyncFromEnv> => {
		this.assertCanSyncIntoThisEnv(body.env, true);
		const selectedModules = this.resolveSelectedModules(body.selectedModules);

		if (body.cleanSync) {
			if (!this.config.allowCleanSync)
				throw new MUSTNeverHappenException(`CleanSync is disabled on this env- to CleanSync into this env, add 'allowCleanSync: true'.`);

			await this.wipeCollections(selectedModules);
		}

		const resetWatermark = !!body.forceFull || !!body.cleanSync;
		const indicator = resetWatermark ? undefined : await this.getEnvSyncIndicator(body.env);
		const watermark = indicator?.backupTimestamp ?? 0;

		this.logInfoBold(`Fast delta sync from env '${body.env}' — watermark: ${watermark}, forceFull: ${!!body.forceFull}, cleanSync: ${!!body.cleanSync}`);
		const {backupInfo, deletedDocs} = await this.fetchLatestBackupDeltaFromEnv(body.env, {
			sinceTimestamp: body.deleteMissing ? watermark : 0,
			selectedModules,
		});
		const backupTimestamp = backupInfo.metadata?.timestamp ?? currentTimeMillis();
		const localDivergence = await this.collectLocalDivergence(selectedModules, watermark);

		const stream = await ModuleBE_BackupDocDB.createBackupReadStream(backupInfo);
		const summary = await this.applyBackupStreamDelta(stream, {
			selectedModules,
			watermark,
			chunkSize: body.chunkSize ?? Const_SyncEnv_ChunkSize,
			deleteMissing: body.deleteMissing,
			deletedDocs,
			localNewer: localDivergence.force,
			leftoverUnseen: localDivergence.leftover,
			localDeleted: localDivergence.deleted,
		});

		await this.setEnvSyncIndicator(body.env, {backupTimestamp, syncTimestamp: currentTimeMillis()});

		this.logInfo(`----  Syncing Other Modules... ----`);
		await dispatch_OnSyncEnvCompleted.dispatchModuleAsync(body.env, this.config.urlMap[body.env], this.config.sessionMap[body.env]!);
		return {summary};
	};

	private wipeCollections = async (selectedModules: string[]) => {
		this.logInfo(`----  Cleaning Collections From DB... ----`);
		const modulesToDelete = RuntimeModules().filter((module: DBModuleType) => selectedModules.includes(module.dbDef?.dbKey));
		for (const module of modulesToDelete) {
			await (module as ModuleBE_BaseDB<any>).collection.delete.yes.iam.sure.iwant.todelete.the.collection.delete();
			this.logInfo(`----  Cleaned Collection ${module.dbDef!.dbKey} ----`);
		}
	};

	/**
	 * Local edits + local deletes after the watermark. Force-set is the union (take the
	 * backup row if it appears). Leftover is still-existing local-newer only — those
	 * missing from the backup were added here and must be deleted. Local tombstones
	 * missing from the backup stay deleted.
	 */
	private collectLocalDivergence = async (selectedModules: string[], watermark: number): Promise<{
		force: SyncEnv_LocalNewerMap,
		leftover: SyncEnv_LocalNewerMap,
		deleted: SyncEnv_LocalNewerMap,
	}> => {
		const modules = arrayToMap(RuntimeModules()
			.filter((module: DBModuleType) => !(!module || !module.dbDef)), module => module.dbDef!.dbKey);
		const leftover: SyncEnv_LocalNewerMap = {};
		const deleted: SyncEnv_LocalNewerMap = {};
		const force: SyncEnv_LocalNewerMap = {};

		await Promise.all(selectedModules.map(async dbKey => {
			const module = modules[dbKey] as ModuleBE_BaseDB<any> | undefined;
			if (!module)
				throw new BadImplementationException(`No DB module for syncable collection '${dbKey}'.`);

			const items = await module.query.unManipulatedQuery({where: {__updated: {$gt: watermark}}});
			leftover[dbKey] = new Set(items.map(item => item._id));

			const tombstones = await ModuleBE_SyncManager.queryDeleted(dbKey, {where: {__updated: {$gt: watermark}}});
			deleted[dbKey] = new Set(tombstones.map(item => item.__docId));

			force[dbKey] = new Set([...leftover[dbKey], ...deleted[dbKey]]);
		}));

		return {force, leftover, deleted};
	};

	/** Calls the source env's {@link getLatestBackupDelta} using the configured per-env url + session headers. */
	private fetchLatestBackupDeltaFromEnv = async (env: string, body: Request_GetLatestBackupDelta): Promise<Response_GetLatestBackupDelta> => {
		const url = this.config.urlMap[env];
		const headers = this.config.sessionMap[env];
		if (!url || !headers)
			throw new BadImplementationException(`Missing urlMap/sessionMap entry for env '${env}' — cannot fetch delta source.`);

		const apiDef = ApiDef_SyncEnv.vv1.getLatestBackupDelta;
		return await AxiosHttpModule
			.createRequest<BodyApi<Response_GetLatestBackupDelta, Request_GetLatestBackupDelta>>({...apiDef, fullUrl: `${url}/${apiDef.path}`})
			.setBody(body)
			.addHeaders(headers)
			.executeSync(true);
	};

	syncFromEnvBackup = async (body: Request_FetchFromEnv): Promise<Response_SyncFromEnv> => {
		this.assertCanSyncIntoThisEnv(body.env, false);

		//CleanSync means deleting collections before syncing them
		if (!this.config.allowCleanSync && body.cleanSync)
			throw new MUSTNeverHappenException(`CleanSync is disabled on this env- to CleanSync into this env, add 'allowCleanSync: true'.`);

		this.logInfoBold('Received API call Fetch From Env!');
		this.logInfo(`Origin env: ${body.env}, backupId: ${body.backupId}`);
		let startTime = undefined; // required for log
		let endTime = undefined; // required for log

		if (this.config.shouldBackupBeforeSync) {
			this.logInfo(`----  Creating Backup... ----`);
			startTime = performance.now(); // required for log
			await this.createBackup();
			endTime = performance.now(); // required for log
			this.logInfo(`Backup took ${((endTime - startTime) / 1000).toFixed(3)} seconds`);
		}

		if (body.cleanSync) {
			this.logInfo(`----  Cleaning Collections From DB... ----`);
			//Delete all modules specified for syncing
			const modulesToDelete = RuntimeModules().filter((module: DBModuleType) => body.selectedModules.includes(module.dbDef?.dbKey));
			for (const module of modulesToDelete) {
				await (module as ModuleBE_BaseDB<any>).collection.delete.yes.iam.sure.iwant.todelete.the.collection.delete();
				this.logInfo(`----  Cleaned Collection ${module.dbDef!.dbKey} ----`);
			}
		}

		//Prepare Syncing data
		const backupInfo = await this.getBackupInfo(body);
		const stream = await ModuleBE_BackupDocDB.createBackupReadStream(backupInfo);

		this.logInfo(`----  Syncing Collections From Backup... ----`);
		startTime = performance.now();
		let response: Response_SyncFromEnv = {};
		if (body.delta) {
			response = {summary: await this.applyDeltaFromBackup(body, backupInfo, stream)};
		} else {
			const collectionFilter = new SyncCollectionFilter(body.selectedModules);
			const collectionWriter = new CollectionBatchWriter(body.chunkSize);
			await new Promise<void>((resolve, reject) => {
				stream
					.pipe(collectionFilter)
					.pipe(collectionWriter)
					.on('finish', () => resolve())
					.on('error', reject);
			});
		}
		endTime = performance.now();
		this.logInfo(`Syncing Collections took ${((endTime - startTime) / 1000).toFixed(3)} seconds`);

		this.logInfo(`----  Syncing Other Modules... ----`);
		await dispatch_OnSyncEnvCompleted.dispatchModuleAsync(body.env, this.config.urlMap[body.env], this.config.sessionMap[body.env]!);
		this.logInfo(`---- DONE Syncing Other Modules----`);

		if (this.config.shouldBackupBeforeSync && endTime !== undefined && startTime !== undefined)
			this.logInfo(`(Backup took ${((endTime - startTime) / 1000).toFixed(3)} seconds)`);

		return response;
	};

	/**
	 * Orchestrates a watermark-based delta apply for the legacy backupId path:
	 * reads the stored per-env watermark, applies only docs newer than it, then advances the indicator.
	 * The backupId path carries no tombstones, so this is upsert-only (deletes flow through syncLatestFromEnv).
	 */
	private applyDeltaFromBackup = async (body: Request_FetchFromEnv, backupInfo: FetchBackupDoc, stream: Readable): Promise<SyncEnvDeltaSummary> => {
		// A wiped collection (cleanSync) or an explicit forceFull must re-import everything from scratch.
		const resetWatermark = !!body.cleanSync || !!body.forceFull;
		const indicator = resetWatermark ? undefined : await this.getEnvSyncIndicator(body.env);
		const watermark = indicator?.backupTimestamp ?? 0;
		const backupTimestamp = backupInfo.metadata?.timestamp ?? currentTimeMillis();

		this.logInfo(`Delta apply from env '${body.env}' — watermark: ${watermark}, backup ts: ${backupTimestamp}`);
		const summary = await this.applyBackupStreamDelta(stream, {
			selectedModules: body.selectedModules,
			watermark,
			chunkSize: body.chunkSize,
			deleteMissing: body.deleteMissing,
		});

		await this.setEnvSyncIndicator(body.env, {backupTimestamp, syncTimestamp: currentTimeMillis()});
		return summary;
	};

	/**
	 * Reusable change-tracked apply engine. Streams a backup, upserts docs whose `__updated`
	 * exceeds the watermark (or whose id is in `localNewer` — local edit / local delete),
	 * drops restored `__deleted__docs` tombstones, deletes leftover local-newer ids missing
	 * from the backup, and (when `deleteMissing` + `deletedDocs` are provided) removes
	 * source-deleted docs locally. An id that is also in the backup is deleted only when
	 * the tombstone is strictly newer than that backup row's `__updated`.
	 */
	applyBackupStreamDelta = async (stream: Readable, options: {
		selectedModules: string[],
		watermark: number,
		chunkSize: number,
		deleteMissing?: boolean,
		deletedDocs?: SyncEnv_DeletedDocRef[],
		localNewer?: SyncEnv_LocalNewerMap,
		leftoverUnseen?: SyncEnv_LocalNewerMap,
		localDeleted?: SyncEnv_LocalNewerMap,
	}): Promise<SyncEnvDeltaSummary> => {
		const summaryBuilder = new SyncEnvDeltaSummaryBuilder(options.watermark);
		const backupRows = options.deleteMissing && options.deletedDocs?.length ? new SyncEnvBackupRowIndex(options.deletedDocs) : undefined;
		const writer = new CollectionDeltaWriter(options.chunkSize, summaryBuilder, options.selectedModules, options.localNewer, options.leftoverUnseen, backupRows);
		await new Promise<void>((resolve, reject) => {
			stream
				.pipe(writer)
				.on('finish', () => resolve())
				.on('error', reject);
		});

		if (options.localDeleted)
			await this.clearRestoredTombstones(options.localDeleted, writer);

		if (options.localNewer) {
			const unseen = writer.unseenLocalNewer();
			if (unseen.length)
				await this.applyDeletes(unseen, options.selectedModules, options.chunkSize, summaryBuilder);
		}

		if (backupRows && options.deletedDocs?.length) {
			const toDelete = options.deletedDocs.filter(ref => backupRows.shouldDelete(ref));
			const kept = options.deletedDocs.length - toDelete.length;
			if (kept)
				this.logInfo(`Kept ${kept} backup rows whose __updated is at least the tombstone time`);

			if (toDelete.length)
				await this.applyDeletes(toDelete, options.selectedModules, options.chunkSize, summaryBuilder);
		}

		return summaryBuilder.summary;
	};

	/** Drop local `__deleted__docs` rows we just restored from the backup, so FE sync does not delete them again. */
	private clearRestoredTombstones = async (localDeleted: SyncEnv_LocalNewerMap, writer: CollectionDeltaWriter) => {
		await Promise.all(Object.keys(localDeleted).map(async dbKey => {
			const restoredIds = [...localDeleted[dbKey]].filter(id => writer.wasSeen(dbKey, id));
			if (!restoredIds.length)
				return;

			await ModuleBE_SyncManager.collection.delete.query({
				where: {__collectionName: dbKey, __docId: {$in: restoredIds}},
			});
		}));
	};

	/** Batch-deletes source tombstones locally, scoped to the selected modules, recording each in the summary. */
	private applyDeletes = async (deletedDocs: SyncEnv_DeletedDocRef[], selectedModules: string[], chunkSize: number, summaryBuilder: SyncEnvDeltaSummaryBuilder) => {
		const allowed = new Set(selectedModules);
		const firestore = ModuleBE_Firebase.createAdminSession().getFirestoreV3().firestore;
		const modules = arrayToMap(RuntimeModules()
			.filter((module: DBModuleType) => !(!module || !module.dbDef)), module => module.dbDef!.dbKey);

		let batch = firestore.batch();
		let pending = 0;
		for (const ref of deletedDocs) {
			if (!allowed.has(ref.__collectionName))
				continue;

			const module = modules[ref.__collectionName];
			if (!module) {
				this.logWarning(`Could not get module for deleted doc with dbKey ${ref.__collectionName}`);
				continue;
			}

			batch.delete(firestore.doc(`${module.dbDef!.backend.name}/${ref.__docId}`));
			summaryBuilder.recordDelete(ref.__collectionName);
			if (++pending === chunkSize) {
				await batch.commit();
				batch = firestore.batch();
				pending = 0;
			}
		}

		if (pending > 0)
			await batch.commit();
	};

	private indicatorRef = (env: string) =>
		ModuleBE_Firebase.createModuleStateFirebaseRef<EnvSyncIndicator>(this, `lastSync/${env}`);

	/** The last applied {backupTimestamp, syncTimestamp} for a source env — the watermark for the next delta. */
	getEnvSyncIndicator = async (env: string): Promise<EnvSyncIndicator | undefined> => {
		return this.indicatorRef(env).get();
	};

	setEnvSyncIndicator = async (env: string, indicator: EnvSyncIndicator): Promise<void> => {
		await this.indicatorRef(env).set(indicator);
	};

	private async getBackupInfo(queryParams: Request_GetMetadata) {
		const {backupId, env} = queryParams;
		if (!env)
			throw new BadImplementationException(`Did not receive env in the fetch from env api call!`);

		return ModuleBE_BackupDocDB.getBackupInfo(backupId, this.config.urlMap[env], this.config.sessionMap[env]);
	}

	syncFirebaseFromBackup = async (queryParams: Request_FetchFirebaseBackup) => {
		try {
			this.logDebug('Getting the firebase backup file');
			const firebaseSessionAdmin = ModuleBE_Firebase.createAdminSession();
			const backupInfo = await this.getBackupInfo(queryParams);
			const database = firebaseSessionAdmin.getDatabase();

			this.logDebug('Reading the file from storage');
			const signedUrlDef: ApiDef<QueryApi<any>> = {
				method: HttpMethod.GET,
				path: '',
				fullUrl: backupInfo.firebaseSignedUrl
			};
			const firebaseFile = await AxiosHttpModule
				.createRequest(signedUrlDef)
				.addHeaders({[HeaderKey_ContentType]: MimeType_json})
				.executeSync();

			this.logDebug('Setting the file in firebase database');
			await database.set('/', firebaseFile);
		} catch (err: any) {
			throw new ApiException(500, err);
		}
	};
}

export const ModuleBE_SyncEnv = new ModuleBE_SyncEnv_Class();

class SyncCollectionFilter
	extends Transform {

	readonly allowedDbKeys: string[];

	constructor(allowedDbKeys: string[]) {
		super({objectMode: true});
		this.allowedDbKeys = allowedDbKeys;
	}

	_transform(chunk: any, encoding: string, callback: Function) {
		if (this.allowedDbKeys.includes(chunk.dbKey)) {
			this.push(chunk);
		}
		callback();
	}
}

class CollectionBatchWriter
	extends Writable {

	private itemCount: number = 0;
	private paginationSize: number;
	private firestore: firestore.Firestore;
	private batchWriter: firestore.WriteBatch;
	private modules;

	constructor(paginationSize: number) {
		super({objectMode: true});
		this.paginationSize = paginationSize;
		const firebaseSessionAdmin = ModuleBE_Firebase.createAdminSession();
		this.firestore = firebaseSessionAdmin.getFirestoreV3().firestore;
		this.batchWriter = this.firestore.batch();
		this.modules = arrayToMap(RuntimeModules()
			.filter((module: DBModuleType) => !(!module || !module.dbDef)), module => module.dbDef!.dbKey);
	}

	async _write(chunk: any, encoding: string, callback: (error?: Error | null) => void) {
		try {
			const module = this.modules[chunk.dbKey];
			if (!module) {
				ModuleBE_SyncEnv.logWarning(`Could not get module for chunk with dbKey ${chunk.dbKey}`);
				callback();
			}

			const collectionName = module.dbDef!.backend.name;
			const docRef = this.firestore.doc(`${collectionName}/${chunk._id}`);
			const data = JSON.parse(chunk.document);
			this.batchWriter.set(docRef, data);
			this.itemCount++;

			if (this.itemCount === this.paginationSize) {
				const prevBatchWriter = this.batchWriter;
				this.batchWriter = this.firestore.batch();
				this.itemCount = 0;
				await prevBatchWriter.commit();
			}
			callback();
		} catch (error) {
			callback(error instanceof Error ? error : new Error(String(error)));
		}
	}

	async _final(callback: (error?: Error | null) => void) {
		try {
			await this.batchWriter.commit();
			callback();
		} catch (err: any) {
			callback(err as Error);
		}
	}
}

/**
 * Change-tracked variant of {@link CollectionBatchWriter}: filters by selected modules and a watermark in a
 * single pass, upserting docs whose `__updated` is strictly newer than the watermark (or whose id is in
 * the local-newer map — force revert). Skipped docs are never written.
 */
class CollectionDeltaWriter
	extends Writable {

	private itemCount: number = 0;
	private readonly paginationSize: number;
	private readonly summaryBuilder: SyncEnvDeltaSummaryBuilder;
	private readonly allowedDbKeys: Set<string>;
	private readonly localNewer?: SyncEnvLocalNewerTracker;
	private readonly backupRows?: SyncEnvBackupRowIndex;
	private firestore: firestore.Firestore;
	private batchWriter: firestore.WriteBatch;
	private modules;

	constructor(paginationSize: number, summaryBuilder: SyncEnvDeltaSummaryBuilder, selectedModules: string[], localNewer?: SyncEnv_LocalNewerMap, leftoverUnseen?: SyncEnv_LocalNewerMap, backupRows?: SyncEnvBackupRowIndex) {
		super({objectMode: true});
		this.paginationSize = paginationSize;
		this.summaryBuilder = summaryBuilder;
		this.allowedDbKeys = new Set(selectedModules);
		this.localNewer = localNewer ? new SyncEnvLocalNewerTracker(localNewer, leftoverUnseen) : undefined;
		this.backupRows = backupRows;
		const firebaseSessionAdmin = ModuleBE_Firebase.createAdminSession();
		this.firestore = firebaseSessionAdmin.getFirestoreV3().firestore;
		this.batchWriter = this.firestore.batch();
		this.modules = arrayToMap(RuntimeModules()
			.filter((module: DBModuleType) => !(!module || !module.dbDef)), module => module.dbDef!.dbKey);
	}

	unseenLocalNewer = () => this.localNewer?.unseen() ?? [];

	wasSeen = (dbKey: string, id: string) => this.localNewer?.wasSeen(dbKey, id) ?? false;

	async _write(chunk: any, encoding: string, callback: (error?: Error | null) => void) {
		try {
			if (!this.allowedDbKeys.has(chunk.dbKey))
				return callback();

			const module = this.modules[chunk.dbKey];
			if (!module) {
				ModuleBE_SyncEnv.logWarning(`Could not get module for chunk with dbKey ${chunk.dbKey}`);
				return callback();
			}

			const data = JSON.parse(chunk.document);
			this.backupRows?.note(chunk.dbKey, chunk._id, data.__updated);
			const force = this.localNewer?.isLocalNewer(chunk.dbKey, chunk._id) ?? false;
			if (force)
				this.localNewer!.markSeen(chunk.dbKey, chunk._id);

			if (!this.summaryBuilder.considerUpsert(chunk.dbKey, data.__updated, force))
				return callback();

			const docRef = this.firestore.doc(`${module.dbDef!.backend.name}/${chunk._id}`);
			this.batchWriter.set(docRef, data);
			this.itemCount++;

			if (this.itemCount === this.paginationSize) {
				const prevBatchWriter = this.batchWriter;
				this.batchWriter = this.firestore.batch();
				this.itemCount = 0;
				await prevBatchWriter.commit();
			}
			callback();
		} catch (error) {
			callback(error instanceof Error ? error : new Error(String(error)));
		}
	}

	async _final(callback: (error?: Error | null) => void) {
		try {
			await this.batchWriter.commit();
			callback();
		} catch (err: any) {
			callback(err as Error);
		}
	}
}
