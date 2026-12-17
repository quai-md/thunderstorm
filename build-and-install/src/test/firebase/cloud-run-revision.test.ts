import {expect} from 'chai';
import {
	applyRevisionFragments,
	asRevisionFragment,
	assertUnitRelativePath,
	FunctionRevisionFragment,
} from '../../main/units/implementations/firebase/cloud-run-revision.js';

const image = 'img:tag';
const envVars = {FUNCTION_TARGET: 'api', GCLOUD_PROJECT: 'quai-md-runtime-dev'};

function baseRevision(): FunctionRevisionFragment {
	return {
		metadata: {
			annotations: {
				'run.googleapis.com/startup-cpu-boost': 'true',
			},
		},
		spec: {
			timeoutSeconds: 540,
			containers: [{
				name: 'worker',
				image: 'base-image',
				ports: [{name: 'http1', containerPort: 8080}],
				env: [{name: 'FUNCTION_TARGET', value: 'api'}],
			}],
		},
	};
}

function annotationsOf(revision: FunctionRevisionFragment): Record<string, string> {
	const metadata = revision.metadata as {annotations: Record<string, string>};
	return metadata.annotations;
}

function workerOf(revision: FunctionRevisionFragment) {
	const spec = revision.spec as {containers: {name: string; image: string; ports: {containerPort: number}[]; env: {name: string; value: string}[]}[]};
	return spec.containers[0];
}

describe('Cloud Run revision fragment', () => {
	it('applies the service file and lets the template override the same key', () => {
		const revision = applyRevisionFragments(
			baseRevision(),
			{
				metadata: {
					annotations: {
						'run.googleapis.com/network-interfaces': '[{"network":"from-file"}]',
						'run.googleapis.com/vpc-access-egress': 'all-traffic',
					},
				},
			},
			{
				metadata: {
					annotations: {
						'run.googleapis.com/vpc-access-egress': 'private-ranges-only',
					},
				},
			},
			image,
			envVars,
		);

		const annotations = annotationsOf(revision);
		expect(annotations['run.googleapis.com/startup-cpu-boost']).to.equal('true');
		expect(annotations['run.googleapis.com/network-interfaces']).to.equal('[{"network":"from-file"}]');
		expect(annotations['run.googleapis.com/vpc-access-egress']).to.equal('private-ranges-only');
	});

	it('keeps a spec field from the file when the template does not set it', () => {
		const revision = applyRevisionFragments(
			baseRevision(),
			{spec: {timeoutSeconds: 30}},
			undefined,
			image,
			envVars,
		);

		expect((revision.spec as {timeoutSeconds: number}).timeoutSeconds).to.equal(30);
	});

	it('pins the worker image, port, and the env the deploy owns', () => {
		const revision = applyRevisionFragments(
			baseRevision(),
			{
				spec: {
					containers: [{
						name: 'worker',
						image: 'fragment-image',
						ports: [{name: 'http1', containerPort: 9090}],
						env: [
							{name: 'FUNCTION_TARGET', value: 'stolen'},
							{name: 'EXTRA', value: 'kept'},
						],
					}],
				},
			},
			undefined,
			image,
			envVars,
		);

		const worker = workerOf(revision);
		expect(worker.image).to.equal(image);
		expect(worker.ports[0].containerPort).to.equal(8080);
		expect(worker.env).to.deep.equal([
			{name: 'FUNCTION_TARGET', value: 'api'},
			{name: 'GCLOUD_PROJECT', value: 'quai-md-runtime-dev'},
			{name: 'EXTRA', value: 'kept'},
		]);
	});

	it('rejects a fragment that removes the worker container', () => {
		expect(() => applyRevisionFragments(baseRevision(), {spec: {containers: []}}, undefined, image, envVars))
			.to.throw(/removed the worker container/);
	});

	it('rejects a full service document and a non-object', () => {
		expect(() => asRevisionFragment({apiVersion: 'serving.knative.dev/v1', kind: 'Service'}, 'cloud-run/api.yaml'))
			.to.throw(/revision fragment/);
		expect(() => asRevisionFragment('annotations: {}', 'template'))
			.to.throw(/must be a Cloud Run revision fragment/);
	});

	it('accepts a unit-relative service file and rejects a path that leaves the unit', () => {
		expect(() => assertUnitRelativePath('cloud-run/dev.yaml')).not.to.throw();
		expect(() => assertUnitRelativePath('/etc/passwd')).to.throw(/stay inside the unit/);
		expect(() => assertUnitRelativePath('cloud-run/../../secret.yaml')).to.throw(/stay inside the unit/);
	});
});
