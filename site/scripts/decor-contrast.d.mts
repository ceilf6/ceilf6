export type Rgb = number[];

export interface DecorLayer {
  rgb: Rgb;
  alpha: number;
}

export interface Foreground {
  id?: string;
  rgb: Rgb;
  alpha: number;
}

export interface ContrastRow {
  theme: string;
  region: string;
  fg: string;
  baseline: number;
  after: number;
  pass: boolean;
}

export const TOKENS_PATH: string;
export const DECOR_CSS_PATH: string;
export const ICP_FOOTER_CSS_PATH: string;
export const THEMES: readonly string[];
export const AA: number;
export const DECOR_REGIONS: Readonly<Record<string, ReadonlyArray<{ id: string; x: number; y: number; layers: number[] }>>>;
export const FOOTER_LAYERS: Readonly<Record<string, number[]>>;

export function luminance(rgb: Rgb): number;
export function contrast(a: Rgb, b: Rgb): number;
export function over(bottom: Rgb, top: Rgb, alpha: number): Rgb;
export function compositeGroup(base: Rgb, layers: DecorLayer[], groupOpacity: number): Rgb;
export function nonEmptySubsets<T>(items: T[]): T[][];
export function loadThemeVars(tokensCss?: string): Record<string, Map<string, string>>;
export function rgbOf(vars: Map<string, string>, name: string): Rgb;
export function numberOf(vars: Map<string, string>, name: string): number;
export function parseRadials(value: string): Array<{
  rx: number;
  ry: number;
  cx: number;
  cy: number;
  channel: string;
  alpha: number;
  stop: number;
}>;
export function pageBackgroundsAt(vars: Map<string, string>, x: number, y: number): Rgb[];
export function loadChannelAlphaCaps(decorCss?: string): Record<1 | 2 | 3 | 4, number>;
export function foregrounds(vars: Map<string, string>): Foreground[];
export function evaluate(args: {
  backgrounds: Rgb[];
  fg: Foreground;
  layerRgbs: DecorLayer[];
  groupOpacity: number;
  requireBaselineAA?: boolean;
}): { baseline: number; after: number; pass: boolean };
export function buildReport(args?: {
  tokensCss?: string;
  decorCss?: string;
  footerCss?: string;
}): ContrastRow[];
