// SPDX-License-Identifier: Apache-2.0

export { FileSink } from "./file.js";
export {
  eventSpanId,
  FORBIDDEN_OTLP_HEADERS,
  hasOtlpCredentials,
  isLoopbackHost,
  isOtlpUrl,
  isoToUnixNano,
  MAX_RESPONSE_BYTES,
  MAX_RETRY_AFTER_MS,
  msToUnixNano,
  type OtlpAnyValue,
  type OtlpEndpoint,
  type OtlpFormatOptions,
  type OtlpKeyValue,
  type OtlpLogRecord,
  type OtlpLogsRequest,
  type OtlpResource,
  type OtlpScope,
  type OtlpSignal,
  OtlpSink,
  type OtlpSinkOptions,
  type OtlpSpan,
  type OtlpSpanLink,
  type OtlpTracesRequest,
  parseOtlpHeader,
  parseOtlpUrl,
  redactUrlCredentials,
  sessionSpanId,
  sessionTraceId,
  toOtlpLogs,
  toOtlpTraces,
} from "./otlp.js";
export { StdoutSink } from "./stdout.js";
export type { DeliveryResult, Sink } from "./types.js";
