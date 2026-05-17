/// <reference types="vite/client" />

declare const __APP_VERSION__: string
declare const __DEV_PROXY_CONFIG__: unknown

interface ImportMetaEnv {
  readonly VITE_DEFAULT_API_URL?: string
  readonly VITE_DEFAULT_OPENAI_API_KEY?: string
  readonly VITE_API_PROXY_AVAILABLE?: string
  readonly VITE_API_PROXY_LOCKED?: string
  readonly VITE_FORCE_RESPONSE_FORMAT_B64_JSON?: string
  readonly VITE_SITE_API_SETTINGS_LOCKED?: string
  readonly VITE_SITE_PREFERENCE_SETTINGS_LOCKED?: string
  readonly VITE_DOCKER_DEPLOYMENT?: string
  readonly VITE_DOCKER_LEGACY_API_URL_USED?: string
}

interface ImportMeta {
  readonly env: ImportMetaEnv
}
