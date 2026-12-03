import { DatePipe } from '@angular/common';
import { Component, computed, effect, inject, input, signal } from '@angular/core';
import { IonBackButton, IonButtons, IonCard, IonCardContent, IonContent, IonHeader, IonToolbar } from '@ionic/angular';
import { Card } from '../../model/Card';
import { DocumentSync } from '../../services/firebase';
import { VendedorService } from '../../services/vendedor.service';

/** Timeline entry rendered in the loyalty card activity log. */
interface CardLogEntry {
    /** Timestamp when the stamp or coupon redemption occurred. */
    data: Date;
    /** Activity category (`'ponto'` for stamps, `'cupom'` for reward redemption). */
    tipo: 'ponto' | 'cupom';
}

/**
 * Seller detail page displaying a single loyalty card's metadata and point/claim timeline.
 */
@Component({
    selector: 'app-cartao-detalhe',
    templateUrl: './cartao-detalhe.page.html',
    styleUrls: ['./cartao-detalhe.page.scss'],
    imports: [DatePipe, IonHeader, IonToolbar, IonButtons, IonBackButton, IonContent, IonCard, IonCardContent],
})
export class CartaoDetalhePage {
    private readonly vendedorService = inject(VendedorService);

    /** Route parameter `:id` identifying the Firestore loyalty card document. */
    readonly id = input.required<string>();

    private readonly cardSync = signal<DocumentSync<Card> | null>(null);

    /** Live-synced Firestore `Card` document. */
    readonly cartao = computed(() => this.cardSync()?.data() ?? null);

    /** Timestamp of the most recent stamp recorded in `pointHistory`, or `null` if none. */
    readonly ultimoPonto = computed<Date | null>(() => this.cartao()?.pointHistory.at(-1) ?? null);

    /** Chronological list of stamp and claim events derived from the card document. */
    readonly registros = computed<CardLogEntry[]>(() => {
        const card = this.cartao();
        if (!card) {
            return [];
        }

        const entries: CardLogEntry[] = card.pointHistory.map((data) => ({
            data,
            tipo: 'ponto',
        }));

        if (card.claimedAt) {
            entries.push({ data: card.claimedAt, tipo: 'cupom' });
        }

        return entries;
    });

    constructor() {
        effect((onCleanup) => {
            const cardId = this.id().trim();
            if (!cardId) {
                this.cardSync.set(null);
                return;
            }

            const sync = this.vendedorService.observeCardById(cardId);
            this.cardSync.set(sync);

            onCleanup(() => {
                sync.unsubscribe();
            });
        });
    }
}
