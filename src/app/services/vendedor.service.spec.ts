import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { FirebaseError } from 'firebase/app';
import { lerQr, montarQrCliente, montarQrCupom } from '../aux/qr/qr-conteudo';
import { Card } from '../model/Card';
import { Store } from '../model/Store';
import { Firebase } from './firebase';
import { VendedorService } from './vendedor.service';

const firestoreMocks = vi.hoisted(() => {
    class MockTimestamp {
        constructor(private readonly date: Date) { }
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
        writeBatch: vi.fn(),
    };
});

vi.mock('firebase/firestore', () => firestoreMocks);

describe('VendedorService', () => {
    let service: VendedorService;
    let storeDoc: Store;
    let batchMock: {
        set: ReturnType<typeof vi.fn>;
        delete: ReturnType<typeof vi.fn>;
        commit: ReturnType<typeof vi.fn>;
    };
    let firebaseMock: {
        db: Record<string, unknown>;
        auth: { currentUser: { uid: string } | null; authStateReady: ReturnType<typeof vi.fn> };
        syncDocument: ReturnType<typeof vi.fn>;
    };

    beforeEach(() => {
        vi.resetAllMocks();

        storeDoc = new Store('storeUid1', 'Café Central', 3, '1 Espresso Grátis', new Date('2026-10-01T10:00:00Z'));

        batchMock = {
            set: vi.fn(),
            delete: vi.fn(),
            commit: vi.fn().mockResolvedValue(undefined),
        };
        firestoreMocks.writeBatch.mockReturnValue(batchMock);

        firebaseMock = {
            db: { __mockDb: true },
            auth: {
                currentUser: { uid: 'storeUid1' },
                authStateReady: vi.fn().mockResolvedValue(undefined),
            },
            syncDocument: vi.fn(),
        };

        firestoreMocks.collection.mockImplementation((_db: unknown, name: string) => ({
            __col: name,
            withConverter: vi.fn().mockReturnValue({ __col: name, __converted: true }),
        }));

        firestoreMocks.doc.mockImplementation((...args: unknown[]) => {
            if (args.length === 1) {
                return {
                    id: 'generatedCardId',
                    withConverter: vi.fn().mockReturnValue({ id: 'generatedCardId', __ref: 'cards/generatedCardId' }),
                };
            }
            const path = `${String(args[1])}/${String(args[2])}`;
            return {
                id: String(args[2]),
                __path: path,
                withConverter: vi.fn().mockReturnValue({ id: String(args[2]), __path: path }),
            };
        });

        firestoreMocks.documentId.mockReturnValue('__name__');
        firestoreMocks.where.mockImplementation((field: unknown, op: string, value: unknown) => ({ field, op, value }));
        firestoreMocks.limit.mockImplementation((n: number) => ({ limit: n }));
        firestoreMocks.query.mockImplementation((...args: unknown[]) => ({ __query: args }));
        firestoreMocks.setDoc.mockResolvedValue(undefined);

        TestBed.configureTestingModule({
            providers: [
                VendedorService,
                { provide: Firebase, useValue: firebaseMock },
            ],
        });

        service = TestBed.inject(VendedorService);
    });

    it('observes all store cards scoped by storeId and sorted client-side by updatedAt desc via Firebase.syncDocument', () => {
        const fakeSync = {
            data: signal<Card[]>([]),
            queryRef: {},
            connection: vi.fn(),
            unsubscribe: vi.fn(),
        };
        firebaseMock.syncDocument.mockReturnValue(fakeSync);

        const result = service.observeCards();

        expect(firestoreMocks.collection).toHaveBeenCalledWith(firebaseMock.db, 'cards');
        expect(firestoreMocks.where).toHaveBeenCalledWith('storeId', '==', 'storeUid1');
        expect(firebaseMock.syncDocument).toHaveBeenCalledTimes(1);

        const sortFn = firebaseMock.syncDocument.mock.calls[0][1] as (a: Card, b: Card) => number;
        expect(typeof sortFn).toBe('function');

        const older = new Card('c1', 'storeUid1', 'u1', 'Café', '', 'Ana', 1, 3, 'incomplete', [], new Date('2026-11-01T10:00:00Z'), new Date('2026-11-02T10:00:00Z'));
        const newer = new Card('c2', 'storeUid1', 'u2', 'Café', '', 'Bruno', 1, 3, 'incomplete', [], new Date('2026-11-01T10:00:00Z'), new Date('2026-11-05T10:00:00Z'));
        expect([older, newer].sort(sortFn).map((c) => c.id)).toEqual(['c2', 'c1']);

        expect(result).toBe(fakeSync);
    });

    it('round-trips customer display names in QR payloads and uses them on first card creation', async () => {
        const now = Date.now();
        const qr = montarQrCliente('clientUid2', now, 'João Pereira da Conceição');
        const parsed = lerQr(qr);

        expect(parsed).toEqual({
            tipo: 'cliente',
            clienteId: 'clientUid2',
            expiraEm: expect.any(Number),
            clienteNome: 'João Pereira da Conceição',
        });

        firestoreMocks.getDoc
            .mockResolvedValueOnce({ exists: () => true, data: () => storeDoc })
            .mockResolvedValueOnce({ exists: () => false });
        firestoreMocks.getDocs.mockResolvedValueOnce({ empty: true, docs: [] });

        const result = await service.processQrCode(qr);

        expect(result.ok).toBe(true);
        expect(result.action).toBe('card_created');
        expect(result.card?.clientName).toBe('João Pereira da Conceição');
        expect(batchMock.set).toHaveBeenCalledTimes(2);
        expect(batchMock.commit).toHaveBeenCalledTimes(1);
    });

    it('adds a point when scanning a client QR with an active incomplete card', async () => {
        const activeCard = new Card(
            'cardActive1',
            'storeUid1',
            'clientUid1',
            'Café Central',
            '1 Espresso Grátis',
            'Maria Silva',
            1,
            3,
            'incomplete',
            [new Date('2026-12-01T10:00:00Z')],
            new Date('2026-12-01T10:00:00Z'),
            new Date('2026-12-01T10:00:00Z'),
            null
        );

        firestoreMocks.getDoc
            .mockResolvedValueOnce({ exists: () => true, data: () => storeDoc })
            .mockResolvedValueOnce({
                exists: () => true,
                data: () => ({ cardId: 'cardActive1', storeId: 'storeUid1', clientId: 'clientUid1' }),
            });

        firestoreMocks.getDocs.mockResolvedValueOnce({
            empty: false,
            docs: [{ data: () => activeCard }],
        });

        const qr = montarQrCliente('clientUid1', Date.now());
        const result = await service.processQrCode(qr);

        expect(result.ok).toBe(true);
        expect(result.action).toBe('point_added');
        expect(result.card?.currentPoints).toBe(2);
        expect(result.card?.status).toBe('incomplete');
        expect(firestoreMocks.setDoc).toHaveBeenCalledTimes(1);
    });

    it('creates a new card and activeCards lock atomically when no active card exists for client', async () => {
        firestoreMocks.getDoc
            .mockResolvedValueOnce({ exists: () => true, data: () => storeDoc })
            .mockResolvedValueOnce({ exists: () => false });

        const qr = montarQrCliente('clientUid2', Date.now());
        const result = await service.processQrCode(qr, 'João Pereira');

        expect(result.ok).toBe(true);
        expect(result.action).toBe('card_created');
        expect(result.card?.currentPoints).toBe(1);
        expect(result.card?.clientName).toBe('João Pereira');
        expect(batchMock.set).toHaveBeenCalledTimes(2);
        expect(batchMock.commit).toHaveBeenCalledTimes(1);
    });

    it('returns card_already_complete when scanning a client QR whose active card is already complete', async () => {
        const completeCard = new Card(
            'cardDone1',
            'storeUid1',
            'clientUid1',
            'Café Central',
            '1 Espresso Grátis',
            'Maria Silva',
            3,
            3,
            'complete'
        );

        firestoreMocks.getDoc
            .mockResolvedValueOnce({ exists: () => true, data: () => storeDoc })
            .mockResolvedValueOnce({
                exists: () => true,
                data: () => ({ cardId: 'cardDone1', storeId: 'storeUid1', clientId: 'clientUid1' }),
            });

        firestoreMocks.getDocs.mockResolvedValueOnce({
            empty: false,
            docs: [{ data: () => completeCard }],
        });

        const qr = montarQrCliente('clientUid1', Date.now());
        const result = await service.processQrCode(qr);

        expect(result.ok).toBe(false);
        expect(result.action).toBe('card_already_complete');
        expect(firestoreMocks.setDoc).not.toHaveBeenCalled();
    });

    it('claims a complete card and deletes its activeCards lock atomically when scanning a coupon QR', async () => {
        const completeCard = new Card(
            'cardReady1',
            'storeUid1',
            'clientUid1',
            'Café Central',
            '1 Espresso Grátis',
            'Maria Silva',
            3,
            3,
            'complete'
        );

        firestoreMocks.getDoc.mockResolvedValueOnce({ exists: () => true, data: () => storeDoc });
        firestoreMocks.getDocs.mockResolvedValueOnce({
            empty: false,
            docs: [{ data: () => completeCard }],
        });

        const qr = montarQrCupom('cardReady1');
        const result = await service.processQrCode(qr);

        expect(result.ok).toBe(true);
        expect(result.action).toBe('card_claimed');
        expect(result.card?.status).toBe('claimed');
        expect(result.card?.claimedAt).toBeInstanceOf(Date);
        expect(batchMock.set).toHaveBeenCalledTimes(1);
        expect(batchMock.delete).toHaveBeenCalledTimes(1);
        expect(batchMock.commit).toHaveBeenCalledTimes(1);
    });

    it('rejects claiming an incomplete card', async () => {
        const incompleteCard = new Card(
            'cardInc1',
            'storeUid1',
            'clientUid1',
            'Café Central',
            '1 Espresso Grátis',
            'Maria Silva',
            1,
            3,
            'incomplete'
        );

        firestoreMocks.getDoc.mockResolvedValueOnce({ exists: () => true, data: () => storeDoc });
        firestoreMocks.getDocs.mockResolvedValueOnce({
            empty: false,
            docs: [{ data: () => incompleteCard }],
        });

        const result = await service.processQrCode(montarQrCupom('cardInc1'));

        expect(result.ok).toBe(false);
        expect(result.action).toBe('card_incomplete');
        expect(batchMock.commit).not.toHaveBeenCalled();
    });

    it('rejects expired client QR codes before hitting Firestore card lookups', async () => {
        firestoreMocks.getDoc.mockResolvedValueOnce({ exists: () => true, data: () => storeDoc });

        const expiredQr = montarQrCliente('clientUid1', Date.now() - 10 * 60 * 1000);
        const result = await service.processQrCode(expiredQr);

        expect(result.ok).toBe(false);
        expect(result.action).toBe('expired_qr');
        expect(firestoreMocks.getDocs).not.toHaveBeenCalled();
    });

    it('returns client_not_found when Firestore rules reject creating a card for a nonexistent client', async () => {
        firestoreMocks.getDoc
            .mockResolvedValueOnce({ exists: () => true, data: () => storeDoc })
            .mockResolvedValueOnce({ exists: () => false });

        firestoreMocks.getDocs.mockResolvedValueOnce({ empty: true, docs: [] });
        batchMock.commit.mockRejectedValueOnce(new FirebaseError('permission-denied', 'Missing permissions'));

        const result = await service.processQrCode(montarQrCliente('ghostClient', Date.now()));

        expect(result.ok).toBe(false);
        expect(result.action).toBe('client_not_found');
    });

    it('inspects QR codes without mutating Firestore for add_point, create_card, claim_card, and rejected cases', async () => {
        // 1. add_point
        const incompleteCard = new Card('card1', 'storeUid1', 'client1', 'Café Central', '1 Espresso', 'Ana', 1, 3, 'incomplete');
        firestoreMocks.getDoc
            .mockResolvedValueOnce({ exists: () => true, data: () => storeDoc })
            .mockResolvedValueOnce({ exists: () => true, data: () => ({ cardId: 'card1', storeId: 'storeUid1', clientId: 'client1' }) });
        firestoreMocks.getDocs.mockResolvedValueOnce({ empty: false, docs: [{ data: () => incompleteCard }] });

        const addIntent = await service.inspectQrCode(montarQrCliente('client1', Date.now()));
        expect(addIntent.ok).toBe(true);
        expect(addIntent.intent).toBe('add_point');
        expect(addIntent.clientId).toBe('client1');
        expect(addIntent.card).toBe(incompleteCard);

        // 2. create_card (uses embedded QR name)
        firestoreMocks.getDoc
            .mockResolvedValueOnce({ exists: () => true, data: () => storeDoc })
            .mockResolvedValueOnce({ exists: () => false });
        const createIntent = await service.inspectQrCode(montarQrCliente('client2', Date.now(), 'Carlos'));
        expect(createIntent.ok).toBe(true);
        expect(createIntent.intent).toBe('create_card');
        expect(createIntent.clientId).toBe('client2');
        expect(createIntent.clientName).toBe('Carlos');

        // 3. claim_card
        const completeCard = new Card('card2', 'storeUid1', 'client1', 'Café Central', '1 Espresso', 'Ana', 3, 3, 'complete');
        firestoreMocks.getDoc.mockResolvedValueOnce({ exists: () => true, data: () => storeDoc });
        firestoreMocks.getDocs.mockResolvedValueOnce({ empty: false, docs: [{ data: () => completeCard }] });

        const claimIntent = await service.inspectQrCode(montarQrCupom('card2'));
        expect(claimIntent.ok).toBe(true);
        expect(claimIntent.intent).toBe('claim_card');
        expect(claimIntent.card).toBe(completeCard);

        // 4. rejected (expired, already complete, incomplete coupon, unauthenticated)
        firestoreMocks.getDoc.mockResolvedValueOnce({ exists: () => true, data: () => storeDoc });
        const expiredIntent = await service.inspectQrCode(montarQrCliente('client1', Date.now() - 10 * 60 * 1000));
        expect(expiredIntent).toMatchObject({ ok: false, intent: 'rejected', action: 'expired_qr' });

        firestoreMocks.getDoc
            .mockResolvedValueOnce({ exists: () => true, data: () => storeDoc })
            .mockResolvedValueOnce({ exists: () => true, data: () => ({ cardId: 'card2', storeId: 'storeUid1', clientId: 'client1' }) });
        firestoreMocks.getDocs.mockResolvedValueOnce({ empty: false, docs: [{ data: () => completeCard }] });
        const alreadyCompleteIntent = await service.inspectQrCode(montarQrCliente('client1', Date.now()));
        expect(alreadyCompleteIntent).toMatchObject({ ok: false, intent: 'rejected', action: 'card_already_complete' });

        firestoreMocks.getDoc.mockResolvedValueOnce({ exists: () => true, data: () => storeDoc });
        firestoreMocks.getDocs.mockResolvedValueOnce({ empty: false, docs: [{ data: () => incompleteCard }] });
        const incompleteCouponIntent = await service.inspectQrCode(montarQrCupom('card1'));
        expect(incompleteCouponIntent).toMatchObject({ ok: false, intent: 'rejected', action: 'card_incomplete' });

        firebaseMock.auth.currentUser = null;
        const unauthIntent = await service.inspectQrCode(montarQrCupom('card2'));
        expect(unauthIntent).toMatchObject({ ok: false, intent: 'rejected', action: 'unauthenticated' });

        expect(firestoreMocks.setDoc).not.toHaveBeenCalled();
        expect(firestoreMocks.writeBatch).not.toHaveBeenCalled();
    });

    it('commits two-step confirmation methods addPointToClient and claimCardById', async () => {
        firestoreMocks.getDoc
            .mockResolvedValueOnce({ exists: () => true, data: () => storeDoc })
            .mockResolvedValueOnce({ exists: () => false });

        const createResult = await service.addPointToClient('clientNew', 'Beatriz');
        expect(createResult.ok).toBe(true);
        expect(createResult.action).toBe('card_created');
        expect(createResult.card?.clientName).toBe('Beatriz');

        const completeCard = new Card('cardDone', 'storeUid1', 'clientNew', 'Café Central', '1 Espresso', 'Beatriz', 3, 3, 'complete');
        firestoreMocks.getDoc.mockResolvedValueOnce({ exists: () => true, data: () => storeDoc });
        firestoreMocks.getDocs.mockResolvedValueOnce({ empty: false, docs: [{ data: () => completeCard }] });

        const claimResult = await service.claimCardById('cardDone');
        expect(claimResult.ok).toBe(true);
        expect(claimResult.action).toBe('card_claimed');
        expect(batchMock.delete).toHaveBeenCalledTimes(1);
    });

    it('supports single-card lookup via getCardById and observeCardById', async () => {
        const expectedCard = new Card('card1', 'storeUid1', 'client1', 'Café Central', '1 Espresso', 'Ana');
        firestoreMocks.getDocs.mockResolvedValueOnce({ empty: false, docs: [{ data: () => expectedCard }] });

        expect(await service.getCardById('card1')).toBe(expectedCard);
        expect(await service.getCardById('   ')).toBeNull();

        const fakeDocSync = {
            data: signal<Card | null>(null),
            docRef: {},
            connection: vi.fn(),
            unsubscribe: vi.fn(),
        };
        firebaseMock.syncDocument.mockReturnValue(fakeDocSync);

        expect(service.observeCardById('card1')).toBe(fakeDocSync);
        expect(firestoreMocks.doc).toHaveBeenCalledWith(firebaseMock.db, 'cards', 'card1');
        expect(() => service.observeCardById(' ')).toThrowError(/Card ID must be a non-empty string/);
    });

    it('updates store settings preserving createdAt and syncs metadata only to non-claimed cards', async () => {
        const activeIncomplete = new Card(
            'cardInc',
            'storeUid1',
            'client1',
            'Café Central',
            '1 Espresso Grátis',
            'Ana',
            2,
            3,
            'incomplete',
            [new Date('2026-11-01T10:00:00Z'), new Date('2026-11-02T10:00:00Z')],
            new Date('2026-11-01T10:00:00Z'),
            new Date('2026-11-02T10:00:00Z'),
            null
        );
        const claimedCard = new Card(
            'cardClaimed',
            'storeUid1',
            'client2',
            'Café Central',
            '1 Espresso Grátis',
            'Bruno',
            3,
            3,
            'claimed',
            [],
            new Date('2026-10-10T10:00:00Z'),
            new Date('2026-10-12T10:00:00Z'),
            new Date('2026-10-12T10:00:00Z')
        );

        firestoreMocks.getDoc.mockResolvedValueOnce({ exists: () => true, data: () => storeDoc });
        firestoreMocks.getDocs.mockResolvedValueOnce({
            docs: [
                { data: () => activeIncomplete },
                { data: () => claimedCard },
            ],
        });

        const updated = await service.updateStore({
            name: '  Novo Café  ',
            pointsRequired: 5,
            rewardDescription: '1 Cappuccino Grátis',
        });

        expect(updated.name).toBe('Novo Café');
        expect(updated.pointsRequired).toBe(5);
        expect(updated.rewardDescription).toBe('1 Cappuccino Grátis');
        expect(updated.createdAt).toBe(storeDoc.createdAt);
        expect(firestoreMocks.setDoc).toHaveBeenCalledTimes(1);

        // Only the active card is synced; claimed card is skipped.
        expect(batchMock.set).toHaveBeenCalledTimes(1);
        const syncedCard = batchMock.set.mock.calls[0][1] as Card;
        expect(syncedCard.id).toBe('cardInc');
        expect(syncedCard.storeName).toBe('Novo Café');
        expect(syncedCard.rewardDescription).toBe('1 Cappuccino Grátis');
        expect(syncedCard.currentPoints).toBe(2);
        expect(batchMock.commit).toHaveBeenCalledTimes(1);
    });

    it('skips card sync when syncActiveCards is false and validates store bounds in updateStore', async () => {
        firestoreMocks.getDoc.mockResolvedValueOnce({ exists: () => true, data: () => storeDoc });

        const updated = await service.updateStore({ name: 'Café Atualizado' }, false);
        expect(updated.name).toBe('Café Atualizado');
        expect(firestoreMocks.getDocs).not.toHaveBeenCalled();
        expect(batchMock.commit).not.toHaveBeenCalled();

        firestoreMocks.getDoc.mockResolvedValue({ exists: () => true, data: () => storeDoc });
        await expect(service.updateStore({ name: '   ' })).rejects.toThrowError(/between 1 and 100/);
        await expect(service.updateStore({ pointsRequired: 0 })).rejects.toThrowError(/between 1 and 100/);
        await expect(service.updateStore({ pointsRequired: 1.5 })).rejects.toThrowError(/between 1 and 100/);
        await expect(service.updateStore({ rewardDescription: 'x'.repeat(301) })).rejects.toThrowError(/300 characters/);
    });
});
