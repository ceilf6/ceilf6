/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_TOKENSIG_ICONS_BASE_URL?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
