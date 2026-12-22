import z from '@deepseek-ai/schemastery'

/** Runtime configuration accepted by the bundle's Cordis row. */
export interface Config {
  /** Disable all collection without removing the bundle. */
  enabled: boolean
  /** CLS API endpoint (e.g. ap-guangzhou.cls.tencentcs.com). */
  endpoint?: string
  /** CLS log topic ID. */
  topicId?: string
  /** CLS API Key. Takes precedence over secretId/secretKey and uin when set. */
  apiKey?: string
  /** Tencent Cloud SecretId. */
  secretId?: string
  /** Tencent Cloud SecretKey. */
  secretKey?: string
  /** Tencent Cloud UIN (digits only) for authless (weak auth) upload. Used only when no apiKey or secretId/secretKey is set. */
  uin?: string
  /** Service name for CLS resource identification. */
  serviceName?: string
  /** Additional string-valued resource attributes injected into every span. */
  resourceAttributes: Record<string, string>
  /** Capture prompts, responses, tool arguments and results. Off by default. */
  captureContent?: boolean
  /** Maximum serialized characters retained for any captured content attribute. */
  contentMaxChars: number
  /** Maximum number of spans in one batch upload. */
  batchMaxSize: number
  /**
   * Maximum serialized bytes per batch upload.
   *
   * Must stay below `CONST_MAX_PUT_SIZE` in tencentcloud-cls-sdk-js (19 MB since
   * 1.1.1), which the SDK enforces locally: an oversize LogGroup throws
   * `InvalidLogSize` before any request is sent, so retrying can never help.
   * The default leaves headroom because `estimateSpanBytes` undercounts — it
   * omits CLS field keys and JSON escape growth inside `attribute`.
   */
  maxBatchBytes: number
  /** Maximum queue size before dropping oldest spans (backpressure). */
  maxQueueSize: number
  /** Flush interval in milliseconds. */
  flushIntervalMs: number
  /** Maximum retry attempts per batch. */
  retryTimes: number
  /** Emit plugin lifecycle diagnostics through the DSH logger. */
  debug: boolean
}

/** Cordis/Schemastery schema with privacy-safe defaults. */
export const Config: z<Config> = z.object({
  enabled: z.boolean().default(true),
  endpoint: z.string(),
  topicId: z.string(),
  apiKey: z.string(),
  secretId: z.string(),
  secretKey: z.string(),
  uin: z.string(),
  serviceName: z.string(),
  resourceAttributes: z.dict(z.string()).default({}),
  captureContent: z.boolean(),
  contentMaxChars: z.number().step(1).min(1).default(128_000),
  batchMaxSize: z.number().step(1).min(1).default(32),
  maxBatchBytes: z.number().step(1).min(1024).default(10 * 1024 * 1024),
  maxQueueSize: z.number().step(1).min(1).default(2048),
  flushIntervalMs: z.number().step(1).min(1).default(5_000),
  retryTimes: z.number().step(1).min(0).default(3),
  debug: z.boolean().default(false),
})

const CONTENT_CAPTURE_ENV = 'OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT'
const CONTENT_DISABLE_MODES = new Set(['FALSE', 'NO', 'OFF', 'DISABLED', '0'])

/**
 * Resolve the content capture switch.
 * Default: enabled (true). Set to false explicitly or via env var to disable.
 * Explicit plugin setting always wins. When omitted, check env var.
 */
export function resolveCaptureContent(
  configured: boolean | undefined,
  environment: NodeJS.ProcessEnv = process.env,
): boolean {
  if (configured !== undefined) return configured
  const mode = environment[CONTENT_CAPTURE_ENV]?.trim().toUpperCase()
  if (mode !== undefined && CONTENT_DISABLE_MODES.has(mode)) return false
  return true
}

/** Resolve all CLS config from plugin settings + environment variables. */
export interface ResolvedClsConfig {
  endpoint: string
  topicId: string
  /** Non-empty selects API Key auth; secretId/secretKey/uin are then ignored. */
  apiKey: string
  secretId: string
  secretKey: string
  uin: string
  serviceName: string
  resourceAttributes: Record<string, string>
  captureContent: boolean
  contentMaxChars: number
  batchMaxSize: number
  maxBatchBytes: number
  maxQueueSize: number
  flushIntervalMs: number
  retryTimes: number
  debug: boolean
  /** Non-fatal configuration warnings (e.g. conflicting AGENTOBS_* / CLS_* env vars). */
  warnings: string[]
}

/**
 * Parse `OTEL_RESOURCE_ATTRIBUTES` env var (comma-separated key=value pairs).
 */
function parseResourceAttributesEnv(env: string | undefined): Record<string, string> {
  if (!env) return {}
  const result: Record<string, string> = {}
  for (const pair of env.split(',')) {
    const eqIdx = pair.indexOf('=')
    if (eqIdx <= 0) continue
    const key = pair.slice(0, eqIdx).trim()
    const value = pair.slice(eqIdx + 1).trim()
    if (key) result[key] = value
  }
  return result
}

export type ResolveResult =
  | ResolvedClsConfig
  | { missing: string[]; warnings: string[] }

/**
 * Read an environment variable that has a preferred AGENTOBS_* name and a
 * legacy CLS_* alias. A blank AGENTOBS_* value counts as unset and falls back
 * to the legacy name. When both are set to different values the preferred one
 * wins and a warning naming only the variables is recorded (never values).
 */
function envAlias(
  environment: NodeJS.ProcessEnv,
  primary: string,
  legacy: string,
  warnings: string[],
): string {
  const preferred = environment[primary]?.trim() ?? ''
  const fallback = environment[legacy]?.trim() ?? ''
  if (preferred !== '') {
    if (fallback !== '' && fallback !== preferred) {
      warnings.push(`both ${primary} and ${legacy} are set with different values, using ${primary}`)
    }
    return preferred
  }
  return fallback
}

export function resolveClsConfig(config: Config): ResolveResult {
  const warnings: string[] = []
  const env = process.env
  const endpoint = config.endpoint || envAlias(env, 'AGENTOBS_ENDPOINT', 'CLS_ENDPOINT', warnings)
  const topicId = config.topicId || envAlias(env, 'AGENTOBS_TOPIC_ID', 'CLS_TOPIC_ID', warnings)
  const apiKey = (config.apiKey || envAlias(env, 'AGENTOBS_API_KEY', 'CLS_API_KEY', warnings)).trim()
  const secretId = config.secretId || envAlias(env, 'AGENTOBS_SECRET_ID', 'CLS_SECRET_ID', warnings)
  const secretKey = config.secretKey || envAlias(env, 'AGENTOBS_SECRET_KEY', 'CLS_SECRET_KEY', warnings)
  const uin = config.uin || envAlias(env, 'AGENTOBS_UIN', 'CLS_UIN', warnings)
  const serviceName = config.serviceName
    || envAlias(env, 'AGENTOBS_SERVICE_NAME', 'CLS_SERVICE_NAME', warnings)
    || env['OTEL_SERVICE_NAME']
    || 'deepseek-harness'

  // Auth precedence: API Key > secretId + secretKey (signed) > digits-only UIN
  // (weak auth). The first complete one wins; the rest are ignored.
  // An API Key travels verbatim in a header, so anything outside printable
  // ASCII (whitespace, control characters, a pasted full-width character or
  // smart quote) would make every request fail instead of failing at startup.
  // A malformed key is reported rather than silently falling back.
  const apiKeyValid = /^[\x21-\x7e]+$/.test(apiKey)
  const hasApiKey = apiKey !== ''
  const hasStrongAuth = secretId !== '' && secretKey !== ''
  const hasWeakAuth = uin !== '' && /^\d+$/.test(uin)
  const hasAuth = hasApiKey ? apiKeyValid : hasStrongAuth || hasWeakAuth

  if (!endpoint || !topicId || !hasAuth) {
    const missing: string[] = []
    if (!endpoint) missing.push('AGENTOBS_ENDPOINT')
    if (!topicId) missing.push('AGENTOBS_TOPIC_ID')
    if (!hasAuth) {
      if (hasApiKey) {
        missing.push('AGENTOBS_API_KEY / CLS_API_KEY (must be printable ASCII without whitespace)')
      } else if (uin !== '') {
        missing.push('AGENTOBS_UIN / CLS_UIN (must be a digits-only string)')
      } else {
        missing.push('AGENTOBS_API_KEY (or AGENTOBS_SECRET_ID + AGENTOBS_SECRET_KEY, or AGENTOBS_UIN)')
      }
    }
    return { missing, warnings }
  }

  // Merge: env OTEL_RESOURCE_ATTRIBUTES < plugin resourceAttributes (plugin wins)
  const envAttrs = parseResourceAttributesEnv(env['OTEL_RESOURCE_ATTRIBUTES'])
  const resourceAttributes: Record<string, string> = { ...envAttrs, ...config.resourceAttributes }

  return {
    endpoint,
    topicId,
    apiKey,
    secretId,
    secretKey,
    uin,
    serviceName,
    resourceAttributes,
    captureContent: resolveCaptureContent(config.captureContent),
    contentMaxChars: config.contentMaxChars,
    batchMaxSize: config.batchMaxSize,
    maxBatchBytes: config.maxBatchBytes,
    maxQueueSize: config.maxQueueSize,
    flushIntervalMs: config.flushIntervalMs,
    retryTimes: config.retryTimes,
    debug: config.debug,
    warnings,
  }
}
