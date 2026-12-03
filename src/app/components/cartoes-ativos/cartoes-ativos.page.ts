import { Component, OnDestroy, OnInit, computed, inject, signal } from '@angular/core';
import { RouterLink } from '@angular/router';
import {
    IonBackButton,
    IonButtons,
    IonContent,
    IonFooter,
    IonHeader,
    IonItem,
    IonLabel,
    IonList,
    IonSearchbar,
    IonTitle,
    IonToolbar,
} from '@ionic/angular';
import { Card } from '../../model/Card';
import { Firebase, QuerySync } from '../../services/firebase';
import { VendedorService } from '../../services/vendedor.service';

/**
 * Full searchable list of active (non-claimed) loyalty cards belonging to the authenticated store.
 */
@Component({
    selector: 'app-cartoes-ativos',
    templateUrl: './cartoes-ativos.page.html',
    styleUrls: ['./cartoes-ativos.page.scss'],
    imports: [
        RouterLink,
        IonHeader,
        IonToolbar,
        IonButtons,
        IonBackButton,
        IonTitle,
        IonContent,
        IonList,
        IonItem,
        IonLabel,
        IonFooter,
        IonSearchbar,
    ],
})
export class CartoesAtivosPage implements OnInit, OnDestroy {
    private readonly firebase = inject(Firebase);
    private readonly vendedorService = inject(VendedorService);

    private readonly cardsSync = signal<QuerySync<Card> | null>(null);
    private destroyed = false;

    /** Case-insensitive client name filter bound to the footer searchbar. */
    readonly busca = signal('');

    /** Filtered list of active (`incomplete` and `complete`) store cards. */
    readonly cartoes = computed(() => {
        const termo = this.busca().trim().toLowerCase();
        const ativos = (this.cardsSync()?.data() ?? []).filter((card) => card.status !== 'claimed');

        return termo
            ? ativos.filter((card) => card.clientName.toLowerCase().includes(termo))
            : ativos;
    });

    /**
     * Subscribes to live Firestore loyalty cards for the authenticated store.
     */
    async ngOnInit(): Promise<void> {
        const isLoggedIn = await this.firebase.isLoggedIn();
        if (!isLoggedIn || this.destroyed) {
            return;
        }

        this.cardsSync.set(this.vendedorService.observeCards());
    }

    /**
     * Marks the page as destroyed and closes the Firestore cards listener.
     */
    ngOnDestroy(): void {
        this.destroyed = true;
        this.cardsSync()?.unsubscribe();
        this.cardsSync.set(null);
    }

    /**
     * Updates the search term as the user types in the searchbar.
     *
     * @param evento - Ionic `ionInput` event emitted by `ion-searchbar`.
     */
    filtrar(evento: Event): void {
        this.busca.set((evento.target as HTMLIonSearchbarElement).value ?? '');
    }
}
