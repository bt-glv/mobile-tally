import { Injectable, inject } from '@angular/core';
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
} from 'firebase/firestore';
import { Card, cardConverter } from '../model/Card';
import { Client, clientConverter } from '../model/Client';
import { DocumentSync, Firebase, QuerySync } from './firebase';

/** Firestore collection name storing customer profiles keyed by Firebase Auth UID. */
const CLIENTS_COLLECTION = 'clients';

/** Firestore collection name storing loyalty cards shared between stores and customers. */
const CARDS_COLLECTION = 'cards';

/** Maximum character length allowed for `Client.name` by `firebase.rules`. */
const MAX_CLIENT_NAME_LENGTH = 100;

/**
 * Manages Firestore read, update, and real-time sync operations for authenticated customers,
 * strictly scoping all queries to the active customer's UID in accordance with `firebase.rules`.
 */
@Injectable({ providedIn: 'root' })
export class ClienteService {
    private readonly firebase = inject(Firebase);

    /**
     * Subscribes to real-time updates for all loyalty cards belonging to the authenticated client,
     * including both active (`incomplete`, `complete`) and inactive (`claimed`) cards, sorted
     * client-side by `updatedAt` descending.
     *
     * Uses `Firebase.syncDocument` with `where('clientId', '==', uid)` so Firestore's built-in
     * single-field index suffices without requiring undeployed composite indexes.
     * Call `unsubscribe()` on the returned handle when leaving the view.
     *
     * @param clientId - Optional explicit client UID; defaults to the currently authenticated Firebase user's UID.
     * @returns A `QuerySync<Card>` handle exposing the reactive card array and cleanup controls.
     * @throws Error if no authenticated Firebase user is available and no `clientId` was provided.
     */
    observeCards(clientId?: string): QuerySync<Card> {
        const uid = this.resolveClientUid(clientId);
        const cardsQuery = this.buildClientCardsQuery(uid);

        return this.firebase.syncDocument(
            cardsQuery,
            (a, b) => b.updatedAt.getTime() - a.updatedAt.getTime()
        );
    }

    /**
     * Performs a one-shot fetch of all loyalty cards (active and claimed) belonging to the
     * authenticated client, sorted from most recently updated to oldest.
     *
     * @param clientId - Optional explicit client UID; defaults to the currently authenticated Firebase user's UID.
     * @returns Promise resolving to all `Card` instances owned by the client.
     * @throws Error if no authenticated Firebase user is available and no `clientId` was provided.
     */
    async getCards(clientId?: string): Promise<Card[]> {
        await this.firebase.auth.authStateReady();
        const uid = this.resolveClientUid(clientId);
        const snapshot = await getDocs(this.buildClientCardsQuery(uid));

        return snapshot.docs
            .map((docSnap) => docSnap.data())
            .sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime());
    }

    /**
     * Fetches a single loyalty card owned by the authenticated client by its Firestore document ID.
     * Uses a `clientId`-scoped query so missing or foreign card IDs safely resolve to `null`
     * without triggering `permission-denied` errors under `firebase.rules`.
     *
     * @param cardId - Firestore document ID of the card to retrieve.
     * @param clientId - Optional explicit client UID; defaults to the currently authenticated Firebase user's UID.
     * @returns The matching `Card` instance, or `null` if not found or `cardId` is blank.
     * @throws Error if no authenticated Firebase user is available and no `clientId` was provided.
     */
    async getCardById(cardId: string, clientId?: string): Promise<Card | null> {
        const trimmedCardId = cardId.trim();
        if (!trimmedCardId) {
            return null;
        }

        await this.firebase.auth.authStateReady();
        const uid = this.resolveClientUid(clientId);
        const cardQuery = query(
            collection(this.firebase.db, CARDS_COLLECTION).withConverter(cardConverter),
            where('clientId', '==', uid),
            where(documentId(), '==', trimmedCardId),
            limit(1)
        );
        const snapshot = await getDocs(cardQuery);

        return snapshot.empty ? null : snapshot.docs[0].data();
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
     * Retrieves the Firestore profile document for the currently authenticated client.
     * Waits for Firebase Auth initialization so it is safe to call immediately on app reload.
     *
     * @returns The authenticated `Client` profile, or `null` if signed out or no profile document exists.
     */
    async getClientInfo(): Promise<Client | null> {
        await this.firebase.auth.authStateReady();
        const currentUser = this.firebase.auth.currentUser;
        if (!currentUser) {
            return null;
        }

        const clientRef = doc(this.firebase.db, CLIENTS_COLLECTION, currentUser.uid).withConverter(clientConverter);
        const snapshot = await getDoc(clientRef);

        return snapshot.exists() ? snapshot.data() : null;
    }

    /**
     * Subscribes to real-time updates for the currently authenticated client's profile document.
     *
     * @param clientId - Optional explicit client UID; defaults to the currently authenticated Firebase user's UID.
     * @returns A `DocumentSync<Client>` handle exposing the reactive client profile signal and cleanup controls.
     * @throws Error if no authenticated Firebase user is available and no `clientId` was provided.
     */
    observeClientInfo(clientId?: string): DocumentSync<Client> {
        const uid = this.resolveClientUid(clientId);
        const clientRef = doc(this.firebase.db, CLIENTS_COLLECTION, uid).withConverter(clientConverter);

        return this.firebase.syncDocument(clientRef);
    }

    /**
     * Updates the display name of the currently authenticated client in `clients/{uid}`,
     * preserving `email` and the immutable `createdAt` timestamp as required by `firebase.rules`.
     *
     * @param name - New display name (trimmed; must be 1..100 characters).
     * @returns The updated `Client` instance persisted to Firestore.
     * @throws Error if `name` is invalid or if no authenticated client profile exists.
     */
    async updateClientName(name: string): Promise<Client> {
        const trimmedName = name.trim();
        if (trimmedName.length < 1 || trimmedName.length > MAX_CLIENT_NAME_LENGTH) {
            throw new Error(`Client name must be between 1 and ${MAX_CLIENT_NAME_LENGTH} characters.`);
        }

        const currentClient = await this.getClientInfo();
        if (!currentClient) {
            throw new Error('No authenticated client profile found in Firestore.');
        }

        const updatedClient = new Client(
            currentClient.id,
            trimmedName,
            currentClient.email,
            currentClient.createdAt
        );

        const clientRef = doc(this.firebase.db, CLIENTS_COLLECTION, currentClient.id).withConverter(clientConverter);
        await setDoc(clientRef, updatedClient);

        return updatedClient;
    }

    /**
     * Builds the `firebase.rules`-compliant Firestore query matching all cards for a given client UID.
     * Uses a single equality filter so no composite Firestore index is required.
     *
     * @param clientId - Customer Firebase Auth UID used in the `where('clientId', '==', clientId)` filter.
     * @returns Typed Firestore `Query<Card>` configured with `cardConverter`.
     */
    private buildClientCardsQuery(clientId: string) {
        return query(
            collection(this.firebase.db, CARDS_COLLECTION).withConverter(cardConverter),
            where('clientId', '==', clientId)
        );
    }

    /**
     * Resolves the target client UID from the explicit argument or the active Firebase Auth session.
     *
     * @param explicitClientId - Optional caller-supplied UID.
     * @returns Non-empty Firebase Auth UID.
     * @throws Error when neither an explicit UID nor a signed-in user is available.
     */
    private resolveClientUid(explicitClientId?: string): string {
        const uid = explicitClientId?.trim() || this.firebase.auth.currentUser?.uid;
        if (!uid) {
            throw new Error('No authenticated client found in Firebase Auth.');
        }

        return uid;
    }
}
