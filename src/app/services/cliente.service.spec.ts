import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Card } from '../model/Card';
import { Client } from '../model/Client';
import { ClienteService } from './cliente.service';
import { Firebase } from './firebase';

const firestoreMocks = vi.hoisted(() => {
    class MockTimestamp {
        constructor(private readonly date: Date) {}
        toDate(): Date {
            return this.date;
        }
        static fromDate(date: Date): MockTimestamp {
            return new MockTimestamp(date);
        }
    }

    return {
        Timestamp: MockTimestamp,
        collection: vi.fn(),
        doc: vi.fn(),
        documentId: vi.fn(),
        getDoc: vi.fn(),
        getDocs: vi.fn(),
        getFirestore: vi.fn(),
        limit: vi.fn(),
        onSnapshot: vi.fn(),
        query: vi.fn(),
        setDoc: vi.fn(),
        where: vi.fn(),
    };
});

vi.mock('firebase/firestore', () => firestoreMocks);

describe('ClienteService', () => {
    let service: ClienteService;
    let firebaseMock: {
        db: Record<string, unknown>;
        auth: { currentUser: { uid: string } | null; authStateReady: ReturnType<typeof vi.fn> };
        syncDocument: ReturnType<typeof vi.fn>;
    };

    beforeEach(() => {
        vi.resetAllMocks();

        firebaseMock = {
            db: { __mockDb: true },
            auth: {
                currentUser: { uid: 'clientUid123' },
                authStateReady: vi.fn().mockResolvedValue(undefined),
            },
            syncDocument: vi.fn(),
        };

        firestoreMocks.collection.mockReturnValue({
            withConverter: vi.fn().mockReturnValue({ __cardsCol: true }),
        });
        firestoreMocks.doc.mockImplementation((_db: unknown, col: string, id: string) => ({
            id,
            __path: `${col}/${id}`,
            withConverter: vi.fn().mockReturnValue({ id, __path: `${col}/${id}` }),
        }));
        firestoreMocks.documentId.mockReturnValue('__name__');
        firestoreMocks.limit.mockImplementation((n: number) => ({ limit: n }));
        firestoreMocks.where.mockImplementation((field: unknown, op: string, value: unknown) => ({ field, op, value }));
        firestoreMocks.query.mockImplementation((...args: unknown[]) => ({ __query: args }));
        firestoreMocks.setDoc.mockResolvedValue(undefined);

        TestBed.configureTestingModule({
            providers: [
                ClienteService,
                { provide: Firebase, useValue: firebaseMock },
            ],
        });

        service = TestBed.inject(ClienteService);
    });

    it('observes all client cards scoped by clientId and sorted client-side by updatedAt desc via Firebase.syncDocument', () => {
        const fakeSync = {
            data: signal<Card[]>([]),
            queryRef: {},
            connection: vi.fn(),
            unsubscribe: vi.fn(),
        };
        firebaseMock.syncDocument.mockReturnValue(fakeSync);

        const result = service.observeCards();

        expect(firestoreMocks.collection).toHaveBeenCalledWith(firebaseMock.db, 'cards');
        expect(firestoreMocks.where).toHaveBeenCalledWith('clientId', '==', 'clientUid123');
        expect(firebaseMock.syncDocument).toHaveBeenCalledTimes(1);

        const sortFn = firebaseMock.syncDocument.mock.calls[0][1] as (a: Card, b: Card) => number;
        expect(typeof sortFn).toBe('function');

        const older = new Card('c1', 's1', 'clientUid123', 'L1', '', 'M', 1, 3, 'incomplete', [], new Date('2026-11-01T10:00:00Z'), new Date('2026-11-02T10:00:00Z'));
        const newer = new Card('c2', 's2', 'clientUid123', 'L2', '', 'M', 1, 3, 'incomplete', [], new Date('2026-11-01T10:00:00Z'), new Date('2026-11-05T10:00:00Z'));
        expect([older, newer].sort(sortFn).map((c) => c.id)).toEqual(['c2', 'c1']);

        expect(result).toBe(fakeSync);
    });

    it('throws when observing cards without an authenticated user or explicit clientId', () => {
        firebaseMock.auth.currentUser = null;

        expect(() => service.observeCards()).toThrowError(/No authenticated client/);
    });

    it('fetches and sorts all client cards (active and claimed) by updatedAt descending', async () => {
        const olderCard = new Card(
            'cardOld',
            'store1',
            'clientUid123',
            'Café',
            '1 Café',
            'Maria',
            5,
            5,
            'claimed',
            [],
            new Date('2026-11-01T10:00:00Z'),
            new Date('2026-11-02T10:00:00Z'),
            new Date('2026-11-02T10:00:00Z')
        );
        const newerCard = new Card(
            'cardNew',
            'store2',
            'clientUid123',
            'Padaria',
            '1 Pão',
            'Maria',
            2,
            5,
            'incomplete',
            [],
            new Date('2026-11-05T10:00:00Z'),
            new Date('2026-11-10T10:00:00Z'),
            null
        );

        firestoreMocks.getDocs.mockResolvedValue({
            docs: [
                { data: () => olderCard },
                { data: () => newerCard },
            ],
        });

        const cards = await service.getCards();

        expect(firebaseMock.auth.authStateReady).toHaveBeenCalledTimes(1);
        expect(firestoreMocks.where).toHaveBeenCalledWith('clientId', '==', 'clientUid123');
        expect(cards.map((c) => c.id)).toEqual(['cardNew', 'cardOld']);
    });

    it('fetches a single card owned by the client via getCardById', async () => {
        const expectedCard = new Card('card1', 'store1', 'clientUid123', 'Café', '1 Café', 'Maria');
        firestoreMocks.getDocs.mockResolvedValueOnce({
            empty: false,
            docs: [{ data: () => expectedCard }],
        });

        const card = await service.getCardById('  card1  ');

        expect(firestoreMocks.where).toHaveBeenCalledWith('clientId', '==', 'clientUid123');
        expect(firestoreMocks.where).toHaveBeenCalledWith('__name__', '==', 'card1');
        expect(firestoreMocks.limit).toHaveBeenCalledWith(1);
        expect(card).toBe(expectedCard);
    });

    it('returns null from getCardById when the card is not found or cardId is empty', async () => {
        expect(await service.getCardById('   ')).toBeNull();
        expect(firestoreMocks.getDocs).not.toHaveBeenCalled();

        firestoreMocks.getDocs.mockResolvedValueOnce({ empty: true, docs: [] });
        expect(await service.getCardById('missingCard')).toBeNull();
    });

    it('observes a single card via observeCardById and throws on blank cardId', () => {
        const fakeDocSync = {
            data: signal<Card | null>(null),
            docRef: {},
            connection: vi.fn(),
            unsubscribe: vi.fn(),
        };
        firebaseMock.syncDocument.mockReturnValue(fakeDocSync);

        const result = service.observeCardById('card1');

        expect(firestoreMocks.doc).toHaveBeenCalledWith(firebaseMock.db, 'cards', 'card1');
        expect(firebaseMock.syncDocument).toHaveBeenCalledTimes(1);
        expect(result).toBe(fakeDocSync);

        expect(() => service.observeCardById('   ')).toThrowError(/Card ID must be a non-empty string/);
    });

    it('retrieves the authenticated client profile from Firestore', async () => {
        const expectedClient = new Client('clientUid123', 'Maria Silva', 'maria@example.com');
        firestoreMocks.getDoc.mockResolvedValue({
            exists: () => true,
            data: () => expectedClient,
        });

        const client = await service.getClientInfo();

        expect(firebaseMock.auth.authStateReady).toHaveBeenCalledTimes(1);
        expect(firestoreMocks.doc).toHaveBeenCalledWith(firebaseMock.db, 'clients', 'clientUid123');
        expect(client).toBe(expectedClient);
    });

    it('returns null from getClientInfo when unauthenticated', async () => {
        firebaseMock.auth.currentUser = null;

        const client = await service.getClientInfo();

        expect(client).toBeNull();
        expect(firestoreMocks.getDoc).not.toHaveBeenCalled();
    });

    it('updates the client display name while preserving email and immutable createdAt', async () => {
        const createdAt = new Date('2026-10-01T12:00:00Z');
        const existingClient = new Client('clientUid123', 'Maria Antiga', 'maria@example.com', createdAt);
        firestoreMocks.getDoc.mockResolvedValueOnce({
            exists: () => true,
            data: () => existingClient,
        });

        const updated = await service.updateClientName('  Maria Nova  ');

        expect(updated.id).toBe('clientUid123');
        expect(updated.name).toBe('Maria Nova');
        expect(updated.email).toBe('maria@example.com');
        expect(updated.createdAt).toBe(createdAt);
        expect(firestoreMocks.setDoc).toHaveBeenCalledTimes(1);
        expect(firestoreMocks.setDoc.mock.calls[0][1]).toBe(updated);
    });

    it('validates name bounds and auth presence in updateClientName', async () => {
        await expect(service.updateClientName('   ')).rejects.toThrowError(/between 1 and 100/);
        await expect(service.updateClientName('a'.repeat(101))).rejects.toThrowError(/between 1 and 100/);

        firebaseMock.auth.currentUser = null;
        await expect(service.updateClientName('Maria')).rejects.toThrowError(/No authenticated client profile/);
        expect(firestoreMocks.setDoc).not.toHaveBeenCalled();
    });
});
