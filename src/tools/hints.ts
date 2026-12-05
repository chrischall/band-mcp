// Context-group hints, published on each tool as `_meta.mint` (the mcp-host
// context-groups contract; the types and builder live in
// `@chrischall/mcp-utils/mint`). Inert data: a host that does not read them
// sees an extra `_meta` key and nothing else.
//
// BAND is where teams, clubs, classes and families coordinate, so every tool
// sits in the `family` domain (the contract has no "social" group). `when`
// names THIS tool's own argument names (the host fills them), never values.

import { mintMeta } from '@chrischall/mcp-utils/mint';

/** `_meta` for a BAND tool: every tool here is in the `family` domain. */
export const familyMeta = mintMeta('family');

/** A read of one record or a reference list. */
export const LOOKUP = familyMeta('lookup');
