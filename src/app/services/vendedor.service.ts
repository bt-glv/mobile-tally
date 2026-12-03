import { Injectable, inject } from '@angular/core';
import { FirebaseError } from 'firebase/app';
import {
    collection,
    doc,
    documentId,
    getDoc,
    getDocs,
    limit,
    query,
    setDoc,
    where,
    writeBatch,
} from 'firebase/firestore';
import { lerQr } from '../aux/qr/qr-conteudo';
import { Card, cardConverter } from '../model/Card';
import { Store, storeConverter } from '../model/Store';
import { DocumentSync, Firebase, QuerySync } from './firebase';

/** Firestore collection name storing merchant profiles keyed by Firebase Auth UID. */
const STORES_COLLECTION = 'stores';

/** Firestore collection name storing loyalty cards issued by stores. */
const CARDS_COLLECTION = 'cards';

/**
 * Firestore lock collection keyed by `{storeId}_{clientId}` enforcing at most one
 * non-claimed card per `(storeId, clientId)` pair as required by `firebase.rules`.
 */
const ACTIVE_CARDS_COLLECTION = 'activeCards';

/** Fallback customer display name when creating a first card without a known client name. */
const DEFAULT_CLIENT_NAME = 'Cliente';

/** Maximum character length allowed for `Card.clientName` by `firebase.rules`. */
const MAX_CLIENT_NAME_LENGTH = 100;

/** Maximum character length allowed for `Store.name` by `firebase.rules`. */
const MAX_STORE_NAME_LENGTH = 100;

/** Maximum character length allowed for `Store.rewardDescription` by `firebase.rules`. */
const MAX_REWARD_DESCRIPTION_LENGTH = 300;

/** Minimum integer value allowed for `Store.pointsRequired` by `firebase.rules`. */
const MIN_POINTS_REQUIRED = 1;

/** Maximum integer value allowed for `Store.pointsRequired` by `firebase.rules`. */
const MAX_POINTS_REQUIRED = 100;

/** Maximum number of write operations Firestore accepts in a single `writeBatch`. */
const MAX_BATCH_WRITES = 500;

/** Pattern matching a raw Firestore document ID / Firebase Auth UID segment without `_` or separators. */
const RAW_ID_PATTERN = /^[A-Za-z0-9-]{1,128}$/;

/** Schema of a deterministic lock document in `activeCards/{storeId}_{clientId}`. */
interface ActiveCardLock {
    /** Document ID of the currently active (non-claimed) card in `cards`. */
    cardId: string;
    /** Owning store Firebase Auth UID. */
    storeId: string;
    /** Target customer Firebase Auth UID. */
    clientId: string;
}

/** Input payload accepted by `VendedorService.updateStore` for updating editable store fields. */
export interface StoreUpdateInput {
    /** Updated store display name (1..100 chars when provided). */
    name?: string;
    /** Updated stamp target per loyalty card (integer 1..100 when provided). */
    pointsRequired?: number;
    /** Updated reward description text (0..300 chars when provided). */
    rewardDescription?: string;
}

/** Discriminated status codes returned after mutating or validating a QR scan operation. */
export type QrScanAction =
    | 'point_added'
    | 'card_created'
    | 'card_claimed'
    | 'card_already_complete'
    | 'card_incomplete'
    | 'card_already_claimed'
    | 'card_not_found'
    | 'client_not_found'
    | 'expired_qr'
    | 'invalid_qr'
    | 'unauthenticated';

/** Structured outcome returned by `VendedorService.processQrCode`, `addPointToClient`, and `claimCardById`. */
export interface QrScanResult {
    /** `true` when the operation mutated Firestore (point added, new card created, or card claimed). */
    ok: boolean;
    /** Specific outcome code identifying the operation performed or rejection reason. */
    action: QrScanAction;
    /** Human-readable status message suitable for showing to the seller. */
    message: string;
    /** Affected or inspected `Card` instance when applicable. */
    card?: Card;
}

/** Discriminated intent produced by a read-only `inspectQrCode` preview before committing writes. */
export type QrInspectIntent = 'add_point' | 'create_card' | 'claim_card' | 'rejected';

/** Read-only preview returned by `VendedorService.inspectQrCode` for confirmation dialogs. */
export interface QrInspectResult {
    /** `true` when the QR payload represents a valid action ready for confirmation. */
    ok: boolean;
    /** Action category that would be performed upon confirmation, or `'rejected'`. */
    intent: QrInspectIntent;
    /** Specific rejection reason when `intent === 'rejected'`. */
    action?: QrScanAction;
    /** Human-readable prompt or error message suitable for confirmation alerts. */
    message: string;
    /** Authenticated store profile evaluated during inspection. */
    store?: Store;
    /** Target customer UID when applicable. */
    clientId?: string;
    /** Resolved customer display name when applicable. */
    clientName?: string;
    /** Existing `Card` instance inspected for stamping or claiming when applicable. */
    card?: Card;
}

/**
 * Manages Firestore operations for authenticated stores (`vendedor`),
 * strictly honoring `firebase.rules` including UID-scoped queries, metadata sync,
 * read-only QR inspection, and atomic `activeCards/{storeId}_{clientId}` lock batches.
 */
@Injectable({ providedIn: 'root' })
export class VendedorService {
    private readonly firebase = inject(Firebase);

    /**
     * Subscribes to real-time updates for all loyalty cards belonging to the authenticated store,
     * sorted client-side by `updatedAt` descending.
     *
     * Uses `Firebase.syncDocument` with `where('storeId', '==', uid)` so Firestore's built-in
     * single-field index suffices without requiring undeployed composite indexes.
     * Call `unsubscribe()` on the returned handle when leaving the view.
     *
     * @param storeId - Optional explicit store UID; defaults to the currently authenticated Firebase user's UID.
     * @returns A `QuerySync<Card>` handle exposing the reactive card array and cleanup controls.
     * @throws Error if no authenticated Firebase user is available and no `storeId` was provided.
     */
    observeCards(storeId?: string): QuerySync<Card> {
        const uid = this.resolveStoreUid(storeId);
        const cardsQuery = this.buildStoreCardsQuery(uid);

        return this.firebase.syncDocument(
            cardsQuery,
            (a, b) => b.updatedAt.getTime() - a.updatedAt.getTime()
        );
    }

    /**
     * Performs a one-shot fetch of all loyalty cards belonging to the authenticated store,
     * sorted from most recently updated to oldest.
     *
     * @param storeId - Optional explicit store UID; defaults to the currently authenticated Firebase user's UID.
     * @returns Promise resolving to all `Card` instances owned by the store.
     * @throws Error if no authenticated Firebase user is available and no `storeId` was provided.
     */
    async getCards(storeId?: string): Promise<Card[]> {
        await this.firebase.auth.authStateReady();
        const uid = this.resolveStoreUid(storeId);
        const snapshot = await getDocs(this.buildStoreCardsQuery(uid));

        return snapshot.docs
            .map((docSnap) => docSnap.data())
            .sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime());
    }

    /**
     * Fetches a single loyalty card owned by the authenticated store by its Firestore document ID.
     *
     * @param cardId - Firestore document ID of the card to retrieve.
     * @param storeId - Optional explicit store UID; defaults to the currently authenticated Firebase user's UID.
     * @returns The matching `Card` instance, or `null` if not found or `cardId` is blank.
     * @throws Error if no authenticated Firebase user is available and no `storeId` was provided.
     */
    async getCardById(cardId: string, storeId?: string): Promise<Card | null> {
        const trimmedCardId = cardId.trim();
        if (!trimmedCardId) {
            return null;
        }

        await this.firebase.auth.authStateReady();
        const uid = this.resolveStoreUid(storeId);

        return this.findStoreCardById(uid, trimmedCardId);
    }

    /**
     * Subscribes to real-time updates for a single loyalty card document via `Firebase.syncDocument`.
     * Call `unsubscribe()` on the returned handle when leaving the view.
     *
     * @param cardId - Non-empty Firestore document ID of the card to observe.
     * @returns A `DocumentSync<Card>` handle exposing the reactive card signal and cleanup controls.
     * @throws Error if `cardId` is blank.
     */
    observeCardById(cardId: string): DocumentSync<Card> {
        const trimmedCardId = cardId.trim();
        if (!trimmedCardId) {
            throw new Error('Card ID must be a non-empty string.');
        }

        const cardRef = doc(this.firebase.db, CARDS_COLLECTION, trimmedCardId).withConverter(cardConverter);
        return this.firebase.syncDocument(cardRef);
    }

    /**
     * Retrieves the Firestore profile document for the currently authenticated store.
     * Waits for Firebase Auth initialization so it is safe to call on page reload.
     *
     * @returns The authenticated `Store` profile, or `null` if signed out or no store document exists.
     */
    async getStoreInfo(): Promise<Store | null> {
        await this.firebase.auth.authStateReady();
        const currentUser = this.firebase.auth.currentUser;
        if (!currentUser) {
            return null;
        }

        const storeRef = doc(this.firebase.db, STORES_COLLECTION, currentUser.uid).withConverter(storeConverter);
        const snapshot = await getDoc(storeRef);

        return snapshot.exists() ? snapshot.data() : null;
    }

    /**
     * Subscribes to real-time updates for the currently authenticated store's profile document.
     *
     * @param storeId - Optional explicit store UID; defaults to the currently authenticated Firebase user's UID.
     * @returns A `DocumentSync<Store>` handle exposing the reactive store profile signal and cleanup controls.
     * @throws Error if no authenticated Firebase user is available and no `storeId` was provided.
     */
    observeStoreInfo(storeId?: string): DocumentSync<Store> {
        const uid = this.resolveStoreUid(storeId);
        const storeRef = doc(this.firebase.db, STORES_COLLECTION, uid).withConverter(storeConverter);

        return this.firebase.syncDocument(storeRef);
    }

    /**
     * Updates the authenticated store's editable profile fields (`name`, `pointsRequired`,
     * `rewardDescription`) while preserving its immutable `createdAt` timestamp.
     *
     * When `syncActiveCards` is `true` (default) and `name` or `rewardDescription` changed,
     * propagates `storeName` and `rewardDescription` to all active (`status !== 'claimed'`)
     * cards owned by the store in `writeBatch` chunks conforming to `isValidCardMetadataSync`
     * in `firebase.rules`.
     *
     * @param updates - Partial update fields for the store profile.
     * @param syncActiveCards - Whether to propagate `storeName` / `rewardDescription` to non-claimed cards.
     * @returns The updated `Store` instance persisted to Firestore.
     * @throws Error if validation fails or no authenticated store profile exists.
     */
    async updateStore(updates: StoreUpdateInput, syncActiveCards = true): Promise<Store> {
        const currentStore = await this.getStoreInfo();
        if (!currentStore) {
            throw new Error('No authenticated store profile found in Firestore.');
        }

        const nextName = updates.name !== undefined ? updates.name.trim() : currentStore.name;
        const nextPointsRequired =
            updates.pointsRequired !== undefined ? updates.pointsRequired : currentStore.pointsRequired;
        const nextRewardDescription =
            updates.rewardDescription !== undefined
                ? updates.rewardDescription.trim()
                : currentStore.rewardDescription;

        if (nextName.length < 1 || nextName.length > MAX_STORE_NAME_LENGTH) {
            throw new Error(`Store name must be between 1 and ${MAX_STORE_NAME_LENGTH} characters.`);
        }
        if (
            !Number.isInteger(nextPointsRequired)
            || nextPointsRequired < MIN_POINTS_REQUIRED
            || nextPointsRequired > MAX_POINTS_REQUIRED
        ) {
            throw new Error(
                `pointsRequired must be an integer between ${MIN_POINTS_REQUIRED} and ${MAX_POINTS_REQUIRED}.`
            );
        }
        if (nextRewardDescription.length > MAX_REWARD_DESCRIPTION_LENGTH) {
            throw new Error(
                `Reward description must not exceed ${MAX_REWARD_DESCRIPTION_LENGTH} characters.`
            );
        }

        const updatedStore = new Store(
            currentStore.id,
            nextName,
            nextPointsRequired,
            nextRewardDescription,
            currentStore.createdAt
        );

        const storeRef = doc(this.firebase.db, STORES_COLLECTION, currentStore.id).withConverter(storeConverter);
        await setDoc(storeRef, updatedStore);

        const metadataChanged =
            nextName !== currentStore.name || nextRewardDescription !== currentStore.rewardDescription;
        if (syncActiveCards && metadataChanged) {
            await this.syncStoreMetadataToActiveCards(currentStore.id, nextName, nextRewardDescription);
        }

        return updatedStore;
    }

    /**
     * Inspects a scanned QR code payload **without mutating Firestore**, allowing the UI to display
     * a confirmation prompt before calling `addPointToClient` or `claimCardById`.
     *
     * @param qrContent - Raw text decoded from the QR scanner or entered manually.
     * @param clientName - Optional fallback client display name if a new card would be created.
     * @returns Read-only `QrInspectResult` indicating the pending intent or why the code was rejected.
     */
    async inspectQrCode(qrContent: string, clientName?: string): Promise<QrInspectResult> {
        const store = await this.getStoreInfo();
        if (!store) {
            return {
                ok: false,
                intent: 'rejected',
                action: 'unauthenticated',
                message: 'Nenhuma loja autenticada encontrada.',
            };
        }

        const trimmed = qrContent.trim();
        if (!trimmed) {
            return {
                ok: false,
                intent: 'rejected',
                action: 'invalid_qr',
                message: 'QR Code inválido.',
            };
        }

        const parsedQr = lerQr(trimmed);
        if (parsedQr) {
            if (parsedQr.tipo === 'cliente') {
                if (parsedQr.expiraEm < Date.now()) {
                    return {
                        ok: false,
                        intent: 'rejected',
                        action: 'expired_qr',
                        message: 'QR Code expirado. Peça ao cliente para atualizar a tela.',
                    };
                }

                return this.inspectClientForPoint(store, parsedQr.clienteId, clientName ?? parsedQr.clienteNome);
            }

            return this.inspectCardForClaim(store, parsedQr.cartaoId);
        }

        if (!RAW_ID_PATTERN.test(trimmed)) {
            return {
                ok: false,
                intent: 'rejected',
                action: 'invalid_qr',
                message: 'Esse código não pertence ao Tally.',
            };
        }

        const matchingCard = await this.findStoreCardById(store.id, trimmed);
        if (matchingCard) {
            return this.buildClaimInspectResult(store, matchingCard);
        }

        return this.inspectClientForPoint(store, trimmed, clientName);
    }

    /**
     * Processes a scanned QR code payload on behalf of the authenticated store in a single step:
     * - **Client QR (`tally:cliente:<clientId>:<expiraEm>[:<clienteNome>]`)**: looks up the active card lock
     *   in `activeCards/{storeId}_{clientId}`. If an `'incomplete'` card exists, adds 1 point;
     *   if no active card exists, atomically creates a new card with 1 point and its lock;
     *   if the active card is already `'complete'`, reports that the reward must be claimed first.
     * - **Coupon / Card QR (`tally:cupom:<cardId>`)**: finds the card owned by this store and,
     *   if its status is `'complete'`, atomically marks it `'claimed'` and removes its lock.
     * - **Raw ID fallback**: if a plain Firestore ID without the `tally:` prefix is supplied,
     *   checks whether it matches one of this store's cards (to claim) before treating it as a `clientId`.
     *
     * @param qrContent - Raw text decoded from the QR scanner or entered manually.
     * @param clientName - Optional client display name override when a brand-new card must be created.
     * @returns A `QrScanResult` describing whether a point was added, a card was created/claimed, or why it failed.
     */
    async processQrCode(qrContent: string, clientName?: string): Promise<QrScanResult> {
        const store = await this.getStoreInfo();
        if (!store) {
            return {
                ok: false,
                action: 'unauthenticated',
                message: 'Nenhuma loja autenticada encontrada.',
            };
        }

        const trimmed = qrContent.trim();
        if (!trimmed) {
            return {
                ok: false,
                action: 'invalid_qr',
                message: 'QR Code inválido.',
            };
        }

        const parsedQr = lerQr(trimmed);
        if (parsedQr) {
            if (parsedQr.tipo === 'cliente') {
                if (parsedQr.expiraEm < Date.now()) {
                    return {
                        ok: false,
                        action: 'expired_qr',
                        message: 'QR Code expirado. Peça ao cliente para atualizar a tela.',
                    };
                }

                return this.addPointForClient(store, parsedQr.clienteId, clientName ?? parsedQr.clienteNome);
            }

            return this.claimStoreCardById(store.id, parsedQr.cartaoId);
        }

        if (!RAW_ID_PATTERN.test(trimmed)) {
            return {
                ok: false,
                action: 'invalid_qr',
                message: 'Esse código não pertence ao Tally.',
            };
        }

        // Fallback for raw IDs (without `tally:` prefix): check if it matches a card of this store first.
        const matchingCard = await this.findStoreCardById(store.id, trimmed);
        if (matchingCard) {
            return this.claimCard(matchingCard);
        }

        return this.addPointForClient(store, trimmed, clientName);
    }

    /**
     * Commits `+1` point to the customer's active card at the authenticated store (or creates a
     * new card with 1 initial point and its lock if none exists). Intended for two-step confirmation
     * flows paired with `inspectQrCode`.
     *
     * @param clientId - Target customer Firebase Auth UID.
     * @param clientName - Optional customer display name used when creating a new card.
     * @returns A `QrScanResult` describing the committed operation or rejection reason.
     */
    async addPointToClient(clientId: string, clientName?: string): Promise<QrScanResult> {
        const store = await this.getStoreInfo();
        if (!store) {
            return {
                ok: false,
                action: 'unauthenticated',
                message: 'Nenhuma loja autenticada encontrada.',
            };
        }

        return this.addPointForClient(store, clientId.trim(), clientName);
    }

    /**
     * Commits a reward claim on a completed card owned by the authenticated store, transitioning
     * it to `'claimed'` and releasing its `activeCards/{storeId}_{clientId}` lock atomically.
     * Intended for two-step confirmation flows paired with `inspectQrCode`.
     *
     * @param cardId - Document ID of the loyalty card to claim.
     * @returns A `QrScanResult` describing the claim outcome or failure reason.
     */
    async claimCardById(cardId: string): Promise<QrScanResult> {
        const store = await this.getStoreInfo();
        if (!store) {
            return {
                ok: false,
                action: 'unauthenticated',
                message: 'Nenhuma loja autenticada encontrada.',
            };
        }

        return this.claimStoreCardById(store.id, cardId.trim());
    }

    /**
     * Inspects a customer's active card state for `(store.id, clientId)` without writing to Firestore.
     *
     * @param store - Authenticated store profile.
     * @param clientId - Candidate customer Firebase Auth UID.
     * @param clientName - Optional display name hint (e.g., decoded from QR payload).
     * @returns Read-only `QrInspectResult` for stamping or creating a card.
     */
    private async inspectClientForPoint(
        store: Store,
        clientId: string,
        clientName?: string
    ): Promise<QrInspectResult> {
        if (!RAW_ID_PATTERN.test(clientId) || clientId === store.id) {
            return {
                ok: false,
                intent: 'rejected',
                action: 'invalid_qr',
                message: 'Código de cliente inválido.',
            };
        }

        const lockRef = doc(this.firebase.db, ACTIVE_CARDS_COLLECTION, this.buildActiveLockId(store.id, clientId));
        const lockSnap = await getDoc(lockRef);

        if (lockSnap.exists()) {
            const lockData = lockSnap.data() as ActiveCardLock;
            const activeCard = await this.findStoreCardById(store.id, lockData.cardId);

            if (!activeCard) {
                return {
                    ok: false,
                    intent: 'rejected',
                    action: 'card_not_found',
                    message: 'Cartão ativo não encontrado para este cliente.',
                };
            }

            if (activeCard.status === 'complete') {
                return {
                    ok: false,
                    intent: 'rejected',
                    action: 'card_already_complete',
                    message: 'Esse cartão já está completo. Escaneie o QR Code do cupom para resgatar.',
                    store,
                    clientId,
                    clientName: activeCard.clientName,
                    card: activeCard,
                };
            }

            if (activeCard.status !== 'incomplete') {
                return {
                    ok: false,
                    intent: 'rejected',
                    action: 'card_already_claimed',
                    message: 'Esse cartão já foi resgatado.',
                    store,
                    clientId,
                    clientName: activeCard.clientName,
                    card: activeCard,
                };
            }

            return {
                ok: true,
                intent: 'add_point',
                message: `Adicionar +1 ponto no cartão de ${activeCard.clientName} (${activeCard.currentPoints}/${activeCard.maxPoints})?`,
                store,
                clientId,
                clientName: activeCard.clientName,
                card: activeCard,
            };
        }

        const resolvedName = await this.resolveClientDisplayName(store.id, clientId, clientName);
        return {
            ok: true,
            intent: 'create_card',
            message: `Criar novo cartão com +1 ponto para ${resolvedName}?`,
            store,
            clientId,
            clientName: resolvedName,
        };
    }

    /**
     * Loads a card owned by `store.id` and evaluates whether it is eligible for claiming.
     *
     * @param store - Authenticated store profile.
     * @param cardId - Document ID of the loyalty card to inspect.
     * @returns Read-only `QrInspectResult` indicating claim eligibility or rejection reason.
     */
    private async inspectCardForClaim(store: Store, cardId: string): Promise<QrInspectResult> {
        const card = await this.findStoreCardById(store.id, cardId);
        if (!card) {
            return {
                ok: false,
                intent: 'rejected',
                action: 'card_not_found',
                message: 'Cartão não encontrado para esta loja.',
            };
        }

        return this.buildClaimInspectResult(store, card);
    }

    /**
     * Maps a loaded `Card` into a read-only `QrInspectResult` for coupon redemption.
     *
     * @param store - Authenticated store profile.
     * @param card - Loaded `Card` owned by the store.
     * @returns Read-only `QrInspectResult` for claiming or status rejection.
     */
    private buildClaimInspectResult(store: Store, card: Card): QrInspectResult {
        if (card.status === 'incomplete') {
            return {
                ok: false,
                intent: 'rejected',
                action: 'card_incomplete',
                message: `Esse cartão ainda não está completo (${card.currentPoints}/${card.maxPoints}).`,
                store,
                clientId: card.clientId,
                clientName: card.clientName,
                card,
            };
        }

        if (card.status === 'claimed') {
            return {
                ok: false,
                intent: 'rejected',
                action: 'card_already_claimed',
                message: 'Esse cupom já foi resgatado.',
                store,
                clientId: card.clientId,
                clientName: card.clientName,
                card,
            };
        }

        return {
            ok: true,
            intent: 'claim_card',
            message: `Validar cupom de ${card.clientName}?`,
            store,
            clientId: card.clientId,
            clientName: card.clientName,
            card,
        };
    }

    /**
     * Propagates updated `storeName` and `rewardDescription` to all active (`status !== 'claimed'`)
     * cards belonging to `storeId` in `writeBatch` chunks respecting Firestore's 500-write limit
     * and `isValidCardMetadataSync` rules.
     *
     * @param storeId - Owning store Firebase Auth UID.
     * @param storeName - Updated store display name.
     * @param rewardDescription - Updated reward description text.
     */
    private async syncStoreMetadataToActiveCards(
        storeId: string,
        storeName: string,
        rewardDescription: string
    ): Promise<void> {
        const snapshot = await getDocs(this.buildStoreCardsQuery(storeId));
        const activeCards = snapshot.docs
            .map((docSnap) => docSnap.data())
            .filter((card) => card.status !== 'claimed');

        for (let offset = 0; offset < activeCards.length; offset += MAX_BATCH_WRITES) {
            const chunk = activeCards.slice(offset, offset + MAX_BATCH_WRITES);
            const batch = writeBatch(this.firebase.db);

            for (const card of chunk) {
                const updatedCard = new Card(
                    card.id,
                    card.storeId,
                    card.clientId,
                    storeName,
                    rewardDescription,
                    card.clientName,
                    card.currentPoints,
                    card.maxPoints,
                    card.status,
                    card.pointHistory,
                    card.createdAt,
                    this.nextMonotonicDate(card.updatedAt),
                    card.claimedAt
                );
                const cardRef = doc(this.firebase.db, CARDS_COLLECTION, card.id).withConverter(cardConverter);
                batch.set(cardRef, updatedCard);
            }

            await batch.commit();
        }
    }

    /**
     * Adds one point to the active card for `(store.id, clientId)`, or atomically creates a new
     * card (starting at 1 point) plus its `activeCards/{storeId}_{clientId}` lock if none exists.
     *
     * @param store - Authenticated store issuing the stamp.
     * @param clientId - Target customer Firebase Auth UID.
     * @param clientName - Optional customer display name used when creating a new card.
     * @returns Outcome describing whether a point was added, a card was created, or an error occurred.
     */
    private async addPointForClient(
        store: Store,
        clientId: string,
        clientName?: string
    ): Promise<QrScanResult> {
        if (!RAW_ID_PATTERN.test(clientId) || clientId === store.id) {
            return {
                ok: false,
                action: 'invalid_qr',
                message: 'Código de cliente inválido.',
            };
        }

        const lockRef = doc(this.firebase.db, ACTIVE_CARDS_COLLECTION, this.buildActiveLockId(store.id, clientId));
        const lockSnap = await getDoc(lockRef);

        if (lockSnap.exists()) {
            const lockData = lockSnap.data() as ActiveCardLock;
            const activeCard = await this.findStoreCardById(store.id, lockData.cardId);

            if (!activeCard) {
                return {
                    ok: false,
                    action: 'card_not_found',
                    message: 'Cartão ativo não encontrado para este cliente.',
                };
            }

            if (activeCard.status === 'complete') {
                return {
                    ok: false,
                    action: 'card_already_complete',
                    message: 'Esse cartão já está completo. Escaneie o QR Code do cupom para resgatar.',
                    card: activeCard,
                };
            }

            if (activeCard.status !== 'incomplete') {
                return {
                    ok: false,
                    action: 'card_already_claimed',
                    message: 'Esse cartão já foi resgatado.',
                    card: activeCard,
                };
            }

            const stampTime = this.nextMonotonicDate(activeCard.updatedAt);
            activeCard.addPoint(stampTime);

            const cardRef = doc(this.firebase.db, CARDS_COLLECTION, activeCard.id).withConverter(cardConverter);
            await setDoc(cardRef, activeCard);

            const completedSuffix = activeCard.isComplete ? ' Cartão completo!' : '';
            return {
                ok: true,
                action: 'point_added',
                message: `+1 ponto adicionado (${activeCard.currentPoints}/${activeCard.maxPoints}).${completedSuffix}`,
                card: activeCard,
            };
        }

        return this.createCardWithFirstPoint(store, clientId, clientName);
    }

    /**
     * Atomically creates a new loyalty card with 1 initial point and its corresponding
     * `activeCards/{storeId}_{clientId}` lock in a single `writeBatch`.
     *
     * @param store - Authenticated store issuing the card.
     * @param clientId - Target customer Firebase Auth UID.
     * @param clientName - Optional customer display name; falls back to previous card name or `DEFAULT_CLIENT_NAME`.
     * @returns Outcome indicating creation success or `client_not_found` if rejected by `firebase.rules`.
     */
    private async createCardWithFirstPoint(
        store: Store,
        clientId: string,
        clientName?: string
    ): Promise<QrScanResult> {
        const resolvedName = await this.resolveClientDisplayName(store.id, clientId, clientName);
        const now = new Date();

        const cardRef = doc(collection(this.firebase.db, CARDS_COLLECTION)).withConverter(cardConverter);
        const lockRef = doc(this.firebase.db, ACTIVE_CARDS_COLLECTION, this.buildActiveLockId(store.id, clientId));

        const newCard = new Card(
            cardRef.id,
            store.id,
            clientId,
            store.name,
            store.rewardDescription,
            resolvedName,
            0,
            store.pointsRequired,
            'incomplete',
            [],
            now,
            now,
            null
        );
        newCard.addPoint(now);

        const lock: ActiveCardLock = {
            cardId: cardRef.id,
            storeId: store.id,
            clientId,
        };

        try {
            const batch = writeBatch(this.firebase.db);
            batch.set(cardRef, newCard);
            batch.set(lockRef, lock);
            await batch.commit();
        } catch (error) {
            if (error instanceof FirebaseError && error.code === 'permission-denied') {
                return {
                    ok: false,
                    action: 'client_not_found',
                    message: 'Cliente não encontrado ou já possui um cartão ativo nesta loja.',
                };
            }
            throw error;
        }

        return {
            ok: true,
            action: 'card_created',
            message: `Novo cartão criado com +1 ponto (${newCard.currentPoints}/${newCard.maxPoints}).`,
            card: newCard,
        };
    }

    /**
     * Looks up a card belonging to `storeId` by document ID and attempts to claim it.
     *
     * @param storeId - Owning store Firebase Auth UID.
     * @param cardId - Document ID of the loyalty card to claim.
     * @returns Outcome indicating whether the card was claimed or why claiming failed.
     */
    private async claimStoreCardById(storeId: string, cardId: string): Promise<QrScanResult> {
        const card = await this.findStoreCardById(storeId, cardId);
        if (!card) {
            return {
                ok: false,
                action: 'card_not_found',
                message: 'Cartão não encontrado para esta loja.',
            };
        }

        return this.claimCard(card);
    }

    /**
     * Atomically transitions a `'complete'` card to `'claimed'` and deletes its
     * `activeCards/{storeId}_{clientId}` lock in a single `writeBatch`.
     *
     * @param card - Loaded `Card` instance belonging to the authenticated store.
     * @returns Outcome indicating claim success or status mismatch (`card_incomplete` / `card_already_claimed`).
     */
    private async claimCard(card: Card): Promise<QrScanResult> {
        if (card.status === 'incomplete') {
            return {
                ok: false,
                action: 'card_incomplete',
                message: `Esse cartão ainda não está completo (${card.currentPoints}/${card.maxPoints}).`,
                card,
            };
        }

        if (card.status === 'claimed') {
            return {
                ok: false,
                action: 'card_already_claimed',
                message: 'Esse cupom já foi resgatado.',
                card,
            };
        }

        const claimTime = this.nextMonotonicDate(card.updatedAt);
        card.claim(claimTime);

        const cardRef = doc(this.firebase.db, CARDS_COLLECTION, card.id).withConverter(cardConverter);
        const lockRef = doc(this.firebase.db, ACTIVE_CARDS_COLLECTION, this.buildActiveLockId(card.storeId, card.clientId));

        const batch = writeBatch(this.firebase.db);
        batch.set(cardRef, card);
        batch.delete(lockRef);
        await batch.commit();

        return {
            ok: true,
            action: 'card_claimed',
            message: 'Cupom resgatado com sucesso!',
            card,
        };
    }

    /**
     * Queries a single card owned by `storeId` matching `cardId`.
     * Using a scoped `where('storeId', '==', storeId)` query avoids `permission-denied` errors
     * when probing card IDs that do not exist or belong to another store.
     *
     * @param storeId - Owning store Firebase Auth UID.
     * @param cardId - Target card document ID.
     * @returns The converted `Card` instance, or `null` if not found for this store.
     */
    private async findStoreCardById(storeId: string, cardId: string): Promise<Card | null> {
        const cardQuery = query(
            collection(this.firebase.db, CARDS_COLLECTION).withConverter(cardConverter),
            where('storeId', '==', storeId),
            where(documentId(), '==', cardId),
            limit(1)
        );
        const snapshot = await getDocs(cardQuery);

        return snapshot.empty ? null : snapshot.docs[0].data();
    }

    /**
     * Resolves a valid `clientName` (1..100 chars) for a newly created card without reading
     * the restricted `clients/{clientId}` collection. Reuses the client's name from a previous
     * card at this store when available, otherwise falls back to `DEFAULT_CLIENT_NAME`.
     *
     * @param storeId - Owning store Firebase Auth UID.
     * @param clientId - Target customer Firebase Auth UID.
     * @param explicitName - Optional display name provided directly by the caller.
     * @returns Non-empty display name capped at `MAX_CLIENT_NAME_LENGTH` characters.
     */
    private async resolveClientDisplayName(
        storeId: string,
        clientId: string,
        explicitName?: string
    ): Promise<string> {
        const cleanedExplicit = explicitName?.trim();
        if (cleanedExplicit) {
            return cleanedExplicit.slice(0, MAX_CLIENT_NAME_LENGTH);
        }

        const previousCardQuery = query(
            collection(this.firebase.db, CARDS_COLLECTION).withConverter(cardConverter),
            where('storeId', '==', storeId),
            where('clientId', '==', clientId),
            limit(1)
        );
        const previousSnapshot = await getDocs(previousCardQuery);
        const previousName = previousSnapshot.empty ? '' : previousSnapshot.docs[0].data().clientName.trim();

        return (previousName || DEFAULT_CLIENT_NAME).slice(0, MAX_CLIENT_NAME_LENGTH);
    }

    /**
     * Builds the `firebase.rules`-compliant Firestore query matching all cards for a given store UID.
     * Uses a single equality filter so no composite Firestore index is required.
     *
     * @param storeId - Store Firebase Auth UID used in the `where('storeId', '==', storeId)` filter.
     * @returns Typed Firestore `Query<Card>` configured with `cardConverter`.
     */
    private buildStoreCardsQuery(storeId: string) {
        return query(
            collection(this.firebase.db, CARDS_COLLECTION).withConverter(cardConverter),
            where('storeId', '==', storeId)
        );
    }

    /**
     * Builds the deterministic lock document ID expected by `firebase.rules` for `activeCards`.
     *
     * @param storeId - Owning store Firebase Auth UID.
     * @param clientId - Target customer Firebase Auth UID.
     * @returns Composite key in the form `{storeId}_{clientId}`.
     */
    private buildActiveLockId(storeId: string, clientId: string): string {
        return `${storeId}_${clientId}`;
    }

    /**
     * Returns a timestamp guaranteed to be `>= previous` so card updates always satisfy
     * `next.updatedAt >= prev.updatedAt` in `firebase.rules` even under slight device clock skew.
     *
     * @param previous - Existing card `updatedAt` timestamp.
     * @returns A `Date` at least as recent as `previous`.
     */
    private nextMonotonicDate(previous: Date): Date {
        return new Date(Math.max(Date.now(), previous.getTime()));
    }

    /**
     * Resolves the target store UID from the explicit argument or the active Firebase Auth session.
     *
     * @param explicitStoreId - Optional caller-supplied UID.
     * @returns Non-empty Firebase Auth UID.
     * @throws Error when neither an explicit UID nor a signed-in user is available.
     */
    private resolveStoreUid(explicitStoreId?: string): string {
        const uid = explicitStoreId?.trim() || this.firebase.auth.currentUser?.uid;
        if (!uid) {
            throw new Error('No authenticated store found in Firebase Auth.');
        }

        return uid;
    }
}
