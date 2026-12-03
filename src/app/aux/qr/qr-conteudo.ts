/** Validity window (3 minutes) for rotating customer identification QR codes. */
export const VALIDADE_QR_CLIENTE = 3 * 60 * 1000;

/** Common prefix identifying all Tally QR code payloads. */
const PREFIXO = 'tally';

/** Discriminated union representing a decoded Tally QR code payload. */
export type ConteudoQr =
    | { tipo: 'cliente'; clienteId: string; expiraEm: number; clienteNome?: string }
    | { tipo: 'cupom'; cartaoId: string };

/**
 * Builds a time-limited QR payload identifying a customer.
 * Optionally embeds the customer's display name (URI-encoded) so a store can
 * populate `Card.clientName` when creating the customer's first loyalty card.
 *
 * @param clienteId - Customer Firebase Auth UID.
 * @param agora - Reference epoch timestamp in milliseconds (defaults to `Date.now()`).
 * @param clienteNome - Optional customer display name to embed in the QR payload.
 * @returns Encoded QR payload string.
 */
export function montarQrCliente(clienteId: string, agora = Date.now(), clienteNome?: string): string {
    const base = `${PREFIXO}:cliente:${clienteId}:${agora + VALIDADE_QR_CLIENTE}`;
    const nomeLimpo = clienteNome?.trim();

    return nomeLimpo ? `${base}:${encodeURIComponent(nomeLimpo)}` : base;
}

/**
 * Builds a QR payload referencing a completed loyalty card ready to be claimed.
 *
 * @param cartaoId - Firestore document ID of the loyalty card.
 * @returns Encoded coupon QR payload string.
 */
export function montarQrCupom(cartaoId: string): string {
    return `${PREFIXO}:cupom:${cartaoId}`;
}

/**
 * Parses a raw QR code string into a typed `ConteudoQr` object, or returns `null`
 * if the text does not match a valid Tally QR format.
 *
 * @param texto - Raw string scanned from a QR code.
 * @returns Parsed `ConteudoQr` payload, or `null` when invalid.
 */
export function lerQr(texto: string): ConteudoQr | null {
    const [prefixo, tipo, id, expiracao, nomeCodificado] = texto.trim().split(':');
    if (prefixo !== PREFIXO || !id) {
        return null;
    }

    if (tipo === 'cliente') {
        const expiraEm = Number(expiracao);
        if (!Number.isFinite(expiraEm)) {
            return null;
        }

        const clienteNome = decodificarNome(nomeCodificado);
        return clienteNome ? { tipo, clienteId: id, expiraEm, clienteNome } : { tipo, clienteId: id, expiraEm };
    }

    if (tipo === 'cupom') {
        return { tipo, cartaoId: id };
    }

    return null;
}

/**
 * Safely decodes an optional URI-encoded customer name segment from a QR payload.
 *
 * @param segmento - Raw URI-encoded name segment.
 * @returns Trimmed display name, or `undefined` if absent or malformed.
 */
function decodificarNome(segmento?: string): string | undefined {
    if (!segmento) {
        return undefined;
    }

    try {
        const decodificado = decodeURIComponent(segmento).trim();
        return decodificado || undefined;
    } catch {
        return undefined;
    }
}
