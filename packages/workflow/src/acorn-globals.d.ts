declare module 'acorn-globals' {
  import type { AnyNode, Identifier, Program } from 'acorn'

  export default function findGlobals(ast: Program): { name: string; nodes: (Identifier & { parents: AnyNode[] })[] }[]
}
