import { join } from 'node:path';
import { mutateDurableYaml, readYamlDocument } from '../../binding/storage/durable-yaml.js';
function isBinding(value) {
    if (!value || typeof value !== 'object')
        return false;
    const record = value;
    return ([record.appId, record.appSecret, record.connectionId, record.ownerOpenId, record.proofId].every((field) => typeof field === 'string' && field.length > 0) && record.clientName === `qq:${record.connectionId}:${record.proofId}`);
}
export class QQBindingStore {
    dataDir;
    constructor(dataDir) {
        this.dataDir = dataDir;
    }
    get path() {
        return join(this.dataDir(), 'qq-channel-bindings.yaml');
    }
    async list() {
        return Object.values(await readYamlDocument(this.path)).filter(isBinding);
    }
    async save(binding) {
        await mutateDurableYaml(this.path, (document) => {
            document[binding.connectionId] = binding;
            return { changed: true, value: undefined };
        });
    }
    async remove(connectionId, expectedProofId) {
        await mutateDurableYaml(this.path, (document) => {
            const existing = document[connectionId];
            const changed = isBinding(existing) &&
                (expectedProofId === undefined || existing.proofId === expectedProofId);
            if (changed)
                delete document[connectionId];
            return { changed, value: undefined };
        });
    }
}
//# sourceMappingURL=qq-store.js.map