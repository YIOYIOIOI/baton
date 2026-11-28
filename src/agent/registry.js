// Re-export Claude Desktop session registry from target adapter path (§4.2).
export {
  pickRegistryDir,
  loadTemplate,
  buildRegistryEntry,
  writeRegistryEntry,
  retitleRegistryEntry,
} from '../adapters/claude/desktop-registry.js';
