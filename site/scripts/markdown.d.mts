// 供 NoteToc.test.tsx 等 TS 测试文件的 tsc -b 严格模式类型检查使用
export interface MarkdownImageSize {
  width: number;
  height: number;
}

export interface MarkdownCompileOptions {
  imageSize?: (src: string) => MarkdownImageSize | null | undefined;
}

export declare function parseFrontmatter(src: string): {
  meta: Record<string, string>;
  body: string;
};

export declare function mdToHtml(md: string, opts?: MarkdownCompileOptions): string;

export declare function compileNote(
  src: string,
  opts?: MarkdownCompileOptions,
): {
  meta: Record<string, string>;
  html: string;
};
