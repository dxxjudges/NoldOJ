// mods/deferredRegister.js —— 参考 NeoForge DeferredRegister：声明式延迟注册 + 注册完成后冻结
'use strict';

const { ResourceLocation } = require('./resourceLocation');

const REGISTRY_TYPES = Object.freeze([
  'routes',
  'tables',
  'nav_items',
  'pages',
  'permissions',
  'hooks',
  'mixins'
]);

class DeferredHolder {
  constructor(id, supplier) {
    this.id = id;
    this._supplier = supplier;
    this._value = undefined;
    this._bound = false;
  }

  bind() {
    if (!this._bound) {
      this._value = typeof this._supplier === 'function' ? this._supplier() : this._supplier;
      this._bound = true;
    }
    return this._value;
  }

  get() {
    if (!this._bound) {
      throw new Error(`DeferredHolder "${this.id.toString()}" accessed before registration phase completed.`);
    }
    return this._value;
  }

  isBound() {
    return this._bound;
  }
}

class DeferredRegister {
  constructor(registryType, modId) {
    if (!REGISTRY_TYPES.includes(registryType)) {
      throw new Error(`Unsupported DeferredRegister type: "${registryType}". Allowed: ${REGISTRY_TYPES.join(', ')}`);
    }
    this.registryType = registryType;
    this.modId = modId;
    this._entries = new Map();
    this._frozen = false;
  }

  register(name, valueOrSupplier) {
    if (this._frozen) {
      throw new Error(`DeferredRegister(${this.registryType}) for mod "${this.modId}" is already frozen.`);
    }
    const id = ResourceLocation.fromNamespaceAndPath(this.modId, name);
    const key = id.toString();
    if (this._entries.has(key)) {
      throw new Error(`Duplicate registration "${key}" in DeferredRegister(${this.registryType}).`);
    }
    const holder = new DeferredHolder(id, valueOrSupplier);
    this._entries.set(key, holder);
    return holder;
  }

  freezeAndCollect() {
    this._frozen = true;
    const items = [];
    for (const holder of this._entries.values()) {
      items.push({ id: holder.id, value: holder.bind() });
    }
    return items;
  }
}

module.exports = { REGISTRY_TYPES, DeferredHolder, DeferredRegister };
