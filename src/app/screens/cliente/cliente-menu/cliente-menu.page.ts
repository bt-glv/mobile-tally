import { Component, OnDestroy, OnInit, computed, effect, inject, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import {
    IonButton,
    IonCard,
    IonCardContent,
    IonContent,
    IonIcon,
    IonThumbnail,
    ModalController,
    NavController,
} from '@ionic/angular';
import { addIcons } from 'ionicons';
import { logOutOutline } from 'ionicons/icons';
import { interval } from 'rxjs';
import { VALIDADE_QR_CLIENTE, montarQrCliente } from '../../../aux/qr/qr-conteudo';
import { CartaoPopupComponent } from '../../../components/cartao-popup/cartao-popup.component';
import { PontosGridComponent } from '../../../components/pontos-grid/pontos-grid.component';
import { QrMolduraComponent } from '../../../components/qr-moldura/qr-moldura.component';
import { ThemeToggleComponent } from '../../../components/theme-toggle/theme-toggle.component';
import { Card } from '../../../model/Card';
import { Client } from '../../../model/Client';
import { ClienteService } from '../../../services/cliente.service';
import { DocumentSync, Firebase, QuerySync } from '../../../services/firebase';

/** Fallback store logo displayed on customer loyalty cards when no custom store image exists. */
const DEFAULT_STORE_LOGO = 'assets/icon/logo-tally.svg';

/**
 * Customer home page displaying the customer's rotating identification QR code
 * and live-synced loyalty cards from Firestore.
 */
@Component({
    selector: 'app-cliente-menu',
    templateUrl: './cliente-menu.page.html',
    styleUrls: ['./cliente-menu.page.scss'],
    imports: [
        IonContent,
        IonCard,
        IonCardContent,
        IonThumbnail,
        IonButton,
        IonIcon,
        QrMolduraComponent,
        PontosGridComponent,
        ThemeToggleComponent,
    ],
})
export class ClienteMenuPage implements OnInit, OnDestroy {
    private readonly clienteService = inject(ClienteService);
    private readonly modalCtrl = inject(ModalController);
    private readonly navigator = inject(NavController);
    private readonly firebase = inject(Firebase);

    private readonly clientSync = signal<DocumentSync<Client> | null>(null);
    private readonly cardsSync = signal<QuerySync<Card> | null>(null);
    private destroyed = false;

    /** Default brand asset rendered as store thumbnail on customer cards. */
    readonly defaultStoreLogo = DEFAULT_STORE_LOGO;

    /** Live-synced Firestore profile for the currently authenticated customer. */
    readonly cliente = computed(() => this.clientSync()?.data() ?? null);

    /** Encoded QR payload identifying the active customer; regenerated periodically. */
    readonly qrCliente = signal('');

    /** All loyalty cards (active and claimed) belonging to the authenticated customer. */
    readonly todosCartoes = computed(() => this.cardsSync()?.data() ?? []);

    /** Active (`incomplete` and `complete`) loyalty cards displayed in the primary list. */
    readonly cartoesAtivos = computed(() =>
        this.todosCartoes().filter((cartao) => cartao.status !== 'claimed')
    );

    /** Previously claimed (`claimed`) loyalty cards kept for customer history. */
    readonly cartoesResgatados = computed(() =>
        this.todosCartoes().filter((cartao) => cartao.status === 'claimed')
    );

    constructor() {
        addIcons({ logOutOutline });

        // Keep QR payload synchronized whenever the active customer profile loads or clears.
        effect(() => {
            this.renovarQr();
        });

        // Rotate the QR code slightly before the 3-minute expiry so it stays valid on screen.
        interval(VALIDADE_QR_CLIENTE - 10_000)
            .pipe(takeUntilDestroyed())
            .subscribe(() => this.renovarQr());
    }

    /**
     * Subscribes to the authenticated customer's Firestore profile and loyalty cards.
     */
    async ngOnInit(): Promise<void> {
        const isLoggedIn = await this.firebase.isLoggedIn();
        if (!isLoggedIn || this.destroyed) {
            return;
        }

        this.clientSync.set(this.clienteService.observeClientInfo());
        this.cardsSync.set(this.clienteService.observeCards());
    }

    /**
     * Marks the view as destroyed and closes active Firestore listeners.
     */
    ngOnDestroy(): void {
        this.destroyed = true;
        this.encerrarSincronizacao();
    }

    /**
     * Opens the loyalty card detail modal for the selected card.
     *
     * @param cartao - Loyalty card to inspect or present as a coupon QR code.
     */
    async abrirCartao(cartao: Card): Promise<void> {
        const modal = await this.modalCtrl.create({
            component: CartaoPopupComponent,
            componentProps: { cartaoId: cartao.id },
            cssClass: 'cartao-popup',
        });
        await modal.present();
    }

    /**
     * Closes active Firestore listeners, signs out from Firebase, and returns to `/login-cliente`.
     */
    async sair(): Promise<void> {
        this.encerrarSincronizacao();
        await this.firebase.logout();
        await this.navigator.navigateRoot('/login-cliente');
    }

    /**
     * Unsubscribes and clears active profile and card Firestore listeners.
     */
    private encerrarSincronizacao(): void {
        this.clientSync()?.unsubscribe();
        this.cardsSync()?.unsubscribe();
        this.clientSync.set(null);
        this.cardsSync.set(null);
    }

    /**
     * Generates a fresh QR code payload embedding the customer's UID and name, or clears it when signed out.
     */
    private renovarQr(): void {
        const cliente = this.cliente();
        this.qrCliente.set(cliente ? montarQrCliente(cliente.id, Date.now(), cliente.name) : '');
    }
}
