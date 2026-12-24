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

export class UalaUnauthorizedError extends Error {}
