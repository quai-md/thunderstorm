import {ImplementationMissingException, mergeObject} from '@nu-art/ts-common';

/**
 * A piece of the Cloud Run revision (`spec.template`).
 * A service file is applied first. The template object overrides the same keys.
 * The deploy then pins the worker image, port, and the env it owns.
 */
export type FunctionRevisionFragment = Record<string, unknown>;

type WorkerContainer = {
	name?: string;
	image?: string;
	ports?: {name: string; containerPort: number}[];
	env?: {name: string; value?: string}[];
};

export function assertUnitRelativePath(serviceFile: string): void {
	if (serviceFile.startsWith('/') || serviceFile.split(/[\\/]/).includes('..'))
		throw new ImplementationMissingException(`serviceFile must stay inside the unit: ${serviceFile}`);
}

export function asRevisionFragment(value: unknown, source: string): FunctionRevisionFragment {
	if (!value || typeof value !== 'object' || Array.isArray(value))
		throw new ImplementationMissingException(`${source} must be a Cloud Run revision fragment`);

	const fragment = value as FunctionRevisionFragment;
	if ('apiVersion' in fragment || 'kind' in fragment)
		throw new ImplementationMissingException(`${source} is a full service document. Pass the revision fragment, the object that lives under spec.template.`);

	return fragment;
}

export function applyRevisionFragments(
	base: FunctionRevisionFragment,
	fileFragment: FunctionRevisionFragment | undefined,
	templateFragment: FunctionRevisionFragment | undefined,
	imageReference: string,
	envVars: Record<string, string>,
): FunctionRevisionFragment {
	let revision = base;
	if (fileFragment)
		revision = mergeObject(revision, fileFragment);
	if (templateFragment)
		revision = mergeObject(revision, templateFragment);

	pinWorkerContainer(revision, imageReference, envVars);
	return revision;
}

function pinWorkerContainer(revision: FunctionRevisionFragment, imageReference: string, envVars: Record<string, string>) {
	const spec = revision.spec as {containers?: WorkerContainer[]} | undefined;
	const containers = spec?.containers;
	if (!containers?.length)
		throw new ImplementationMissingException('Cloud Run revision fragment removed the worker container');

	const worker = containers.find(container => container.name === 'worker') ?? containers[0];
	worker.name = 'worker';
	worker.image = imageReference;
	worker.ports = [{name: 'http1', containerPort: 8080}];
	const extra = (worker.env ?? []).filter(entry => entry?.name && !(entry.name in envVars));
	worker.env = [
		...Object.entries(envVars).map(([name, value]) => ({name, value})),
		...extra,
	];
}
