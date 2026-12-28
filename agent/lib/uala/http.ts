import {
  type FetchLike,
  OAuthError,
  OAuthErrorCode,
  ProtocolError,
  SdkError,
  SdkErrorCode,
  SdkHttpError,
} from "@modelcontextprotocol/client";
import { HTTP_TIMEOUT_MS, UALA_BASE_URL } from "./config.ts";
import { UalaError, UalaRequestError } from "./errors.ts";

export type FetchImpl = typeof fetch;

const OAUTH_CODES: ReadonlySet<string> = new Set(Object.values(OAuthErrorCode));

/**
 * The only way out to Ualá. Every request may carry a token, a code or a
 * client secret, so it stays on Ualá's origin and never follows a redirect.
 * The timeout signal stays attached to the body, not just to the headers.
 */
export function createUalaFetch(
  fetchImpl: FetchImpl,
  options: { timeoutMs?: number; onStatus?: (status: number) => void } = {},
): FetchLike {
  return async (url, init) => {
    if (new URL(url).origin !== UALA_BASE_URL) {
      throw new UalaError("Se bloqueó un pedido fuera del dominio de Ualá.");
    }
    const timeout = AbortSignal.timeout(options.timeoutMs ?? HTTP_TIMEOUT_MS);
    const res = await fetchImpl(url, {
      ...init,
      redirect: "error",
      signal: init?.signal ? AbortSignal.any([init.signal, timeout]) : timeout,
    });
    options.onStatus?.(res.status);
    return res;
  };
}

/**
 * Short, safe category for a failure. SDK error messages quote the response
 * body, and these strings reach the logs, nook.db and the model, so nothing
 * from `err.message` is ever copied.
 */
export function describeFailure(err: unknown, status?: number): string {
  if (err instanceof UalaError) {
    return err.message;
  }
  if (
    (err instanceof SdkError && err.code === SdkErrorCode.RequestTimeout) ||
    (err instanceof Error && ["TimeoutError", "AbortError"].includes(err.name))
  ) {
    return "tiempo de espera agotado";
  }
  const httpStatus = err instanceof SdkHttpError ? err.status : status;
  const code =
    err instanceof OAuthError && OAUTH_CODES.has(err.code) ? err.code : null;
  if (httpStatus !== undefined && httpStatus >= 400) {
    return `estado ${httpStatus}${code ? `, ${code}` : ""}`;
  }
  if (code) {
    return code;
  }
  if (err instanceof ProtocolError) {
    return `error MCP ${err.code}`;
  }
  if (httpStatus !== undefined || err instanceof SdkError) {
    return "respuesta inválida";
  }
  return err instanceof TypeError ? "error de red" : "error inesperado";
}

/** Masks anything long enough to be a token, in case Ualá echoes one. */
function maskSecrets(text: string): string {
  return text.replace(/[\w.~+/=-]{20,}/gu, "[oculto]").slice(0, 200);
}

/** Runs one OAuth operation of the SDK and turns any failure into a safe error. */
export async function ualaRequest<T>(
  fetchImpl: FetchImpl,
  action: string,
  run: (fetchFn: FetchLike) => Promise<T>,
): Promise<T> {
  let status: number | undefined;
  try {
    return await run(
      createUalaFetch(fetchImpl, {
        onStatus: (value) => {
          status = value;
        },
      }),
    );
  } catch (err) {
    // A gateway answering 429 or 5xx says nothing about the grant, whatever
    // its body claims.
    const conclusive =
      status !== undefined && status < 500 && status !== 429;
    const rejection =
      conclusive && err instanceof OAuthError && OAUTH_CODES.has(err.code)
        ? err
        : null;
    throw new UalaRequestError(
      `No se pudo ${action} (${describeFailure(err, status)}).`,
      rejection?.code ?? null,
      rejection && maskSecrets(rejection.message),
    );
  }
}
