import { Component, OnDestroy, OnInit, computed, inject, signal } from '@angular/core';
import { RouterLink } from '@angular/router';
import { IonButton, IonContent, IonItem, IonLabel, IonList } from '@ionic/angular';
import { CabecalhoLojaComponent } from '../../../components/cabecalho-loja/cabecalho-loja.component';
import { Card } from '../../../model/Card';
import { Firebase, QuerySync } from '../../../services/firebase';
import { VendedorService } from '../../../services/vendedor.service';

/** Maximum number of recent active loyalty cards shown on the seller summary page. */
const LIMITE_RESUMO = 5;

/**
 * Seller overview page listing the store's most recent active loyalty cards from Firestore.
 */
@Component({
    selector: 'app-vendedor-cartoes',
    templateUrl: './cartoes.page.html',
    styleUrls: ['./cartoes.page.scss'],
    imports: [RouterLink, IonContent, IonList, IonItem, IonLabel, IonButton, CabecalhoLojaComponent],
})
export class CartoesPage implements OnInit, OnDestroy {
    private readonly firebase = inject(Firebase);
    private readonly vendedorService = inject(VendedorService);

    private readonly cardsSync = signal<QuerySync<Card> | null>(null);
    private destroyed = false;

    /** All active (non-claimed) loyalty cards belonging to the authenticated store. */
    private readonly todos = computed(() =>
        (this.cardsSync()?.data() ?? []).filter((card) => card.status !== 'claimed')
    );

    /** Most recent active loyalty cards capped at `LIMITE_RESUMO`. */
    readonly recentes = computed(() => this.todos().slice(0, LIMITE_RESUMO));

    /** Indicates whether the store has more active cards beyond `LIMITE_RESUMO`. */
    readonly temMais = computed(() => this.todos().length > LIMITE_RESUMO);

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
}
