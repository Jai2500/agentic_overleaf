export {
  computeMinimalTextOps,
  applyTextOps,
  type TextOp,
} from './minimalTextOps.js';

export {
  checkLatexSyntax,
  MAX_SYNTAX_ISSUES,
  type LatexSyntaxIssue,
  type LatexSyntaxCheckResult,
} from './syntaxCheck.js';

export {
  checkRefIntegrity,
  type SymbolOccurrence,
  type RefIntegrityResult,
  type RefIntegrityFilesInput,
} from './refIntegrity.js';

export {
  parseLatexOutline,
  buildOutlineTree,
  MAX_OUTLINE_SECTIONS,
  SECTION_LEVEL,
  type SectionCommand,
  type LatexSection,
  type LatexOutlineNode,
} from './outline.js';

export {
  threeWayTextMerge,
  threeWayBibMerge,
  tokenizeLatexSemantic,
  assembleResolvedMerge,
  type SemanticUnit,
  type MergeSegment,
  type LatexMergeWarning,
  type ThreeWayMergeOptions,
  type ThreeWayMergeResult,
} from './threeWayMerge.js';
