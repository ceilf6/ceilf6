// 供 NoteToc.test.tsx 等 TS 测试文件的 tsc -b 严格模式类型检查使用
export interface HeadingSlugger {
  (text: string): string;
  reserve(existingId: string): void;
}

export declare function stripInlineHtmlToText(inlineHtml: string): string;
export declare function slugifyHeadingBase(text: string): string;
export declare function createHeadingSlugger(): HeadingSlugger;
