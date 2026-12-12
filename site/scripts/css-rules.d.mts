// 与 css-rules.mjs 同名同目录——供 color-tokens.test.ts 等 TS 测试文件的 tsc -b 提供类型声明
export interface CssDeclaration {
  file: string;
  line: number;
  selector: string;
  atRule: string | null;
  prop: string;
  value: string;
}

export interface CssRule {
  file: string;
  line: number;
  selector: string;
  atRule: string | null;
  declarations: CssDeclaration[];
}

export declare const VALID_TOKEN_RGB_CALL_RE: RegExp;
export declare const ALL_COLOR_FN_RE: RegExp;
export declare const NAMED_COLOR_RE: RegExp;

export declare function collectFiles(
  dir: string,
  predicate: (name: string) => boolean,
): string[];
export declare function stripCssCommentsPreservingLines(css: string): string;
export declare function stripQuotedStrings(value: string): string;
export declare function buildLineStarts(text: string): number[];
export declare function lineNumberAt(lineStarts: number[], offset: number): number;
export declare function parseCssRules(
  css: string,
  baseOffset: number,
  file: string,
  atRule: string | null,
  lineStarts: number[],
): CssRule[];
export declare function extractFunctionCalls(value: string, fnRegex: RegExp): string[];
export declare function findColorLiteralsInValue(rawValue: string): string[];
export declare function isNeutralWhiteLiteral(literal: string): boolean;
export declare function isNeutralWhiteOrBlackLiteral(literal: string): boolean;
export interface SubjectCompound {
  tag: string;
  classes: string[];
  pseudos: string[];
  hasPseudoElement: boolean;
}

export declare const OPAQUE_RAW_ACCENT_RE: RegExp;
export declare function splitSelectorBranches(selector: string): string[];
export declare function parseSubjectCompounds(branch: string): SubjectCompound[];
