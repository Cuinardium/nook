export class UalaError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UalaError";
  }
}

export class UalaNotConnectedError extends UalaError {
  constructor(principalId: string) {
    super(
      `Ualá no está conectada para ${principalId}. Corré el alta manual: node scripts/uala.ts authorize --principal ${principalId}`,
    );
    this.name = "UalaNotConnectedError";
  }
}

export class UalaReauthRequiredError extends UalaError {
  constructor(principalId: string, detail?: string) {
    super(
      `La conexión con Ualá de ${principalId} requiere reconectar${
        detail ? ` (${detail})` : ""
      }. Corré: node scripts/uala.ts authorize --principal ${principalId}`,
    );
    this.name = "UalaReauthRequiredError";
  }
}

/**
 * A request to Ualá failed. `oauthCode` is only set for a genuine OAuth
 * rejection. `oauthDetail` is text written by Ualá: only for the operator's
 * logs, never for the message, nook.db or the model.
 */
export class UalaRequestError extends UalaError {
  readonly oauthCode: string | null;
  readonly oauthDetail: string | null;

  constructor(
    message: string,
    oauthCode: string | null = null,
    oauthDetail: string | null = null,
  ) {
    super(message);
    this.name = "UalaRequestError";
    this.oauthCode = oauthCode;
    this.oauthDetail = oauthDetail;
  }
}

/**
 * The tool ran and answered `isError`. `status` is the upstream status Ualá
 * reports inside the text. The text itself stays out of the error, so the one
 * thing callers need from it is read here: `missingAccount` means the user
 * simply does not have that account.
 */
export class UalaToolError extends UalaError {
  readonly status: number | null;
  readonly missingAccount: boolean;

  constructor(
    toolName: string,
    status: number | null,
    missingAccount = false,
  ) {
    super(
      `La consulta ${toolName} de Ualá falló${status ? ` (HTTP ${status})` : ""}.`,
    );
    this.name = "UalaToolError";
    this.status = status;
    this.missingAccount = missingAccount;
  }
}
