import { Component, Input, OnDestroy, OnInit, computed, inject, signal } from '@angular/core';
import { IonButton, IonIcon, IonThumbnail, ModalController } from '@ionic/angular';
import { addIcons } from 'ionicons';
import { close } from 'ionicons/icons';
import { montarQrCupom } from '../../aux/qr/qr-conteudo';
import { Card } from '../../model/Card';
import { ClienteService } from '../../services/cliente.service';
import { DocumentSync } from '../../services/firebase';
import { PontosGridComponent } from '../pontos-grid/pontos-grid.component';
import { QrMolduraComponent } from '../qr-moldura/qr-moldura.component';

/** Fallback store logo rendered inside the loyalty card modal. */
const DEFAULT_STORE_LOGO = 'assets/icon/logo-tally.svg';

/**
 * Modal popup displaying a customer's loyalty card progress or its redemption coupon QR code.
 */
@Component({
    selector: 'app-cartao-popup',
    templateUrl: './cartao-popup.component.html',
    styleUrls: ['./cartao-popup.component.scss'],
    imports: [IonButton, IonIcon, IonThumbnail, PontosGridComponent, QrMolduraComponent],
})
export class CartaoPopupComponent implements OnInit, OnDestroy {
    private readonly modalCtrl = inject(ModalController);
    private readonly clienteService = inject(ClienteService);

    /** Firestore document ID of the loyalty card to observe. */
    @Input({ required: true }) cartaoId!: string;

    private readonly cardSync = signal<DocumentSync<Card> | null>(null);

    /** Default brand asset used as store thumbnail. */
    readonly defaultStoreLogo = DEFAULT_STORE_LOGO;

    /** Live-synced Firestore card instance. */
    readonly cartao = computed(() => this.cardSync()?.data() ?? null);

    /** Whether the card is ready to be redeemed with a coupon QR code. */
    readonly completo = computed(() => this.cartao()?.status === 'complete');

    /** Whether the card reward has already been claimed. */
    readonly resgatado = computed(() => this.cartao()?.status === 'claimed');

    /** Encoded coupon QR payload displayed when `completo()` is `true`. */
    readonly qrCupom = computed(() => {
        const card = this.cartao();
        return card ? montarQrCupom(card.id) : '';
    });

    constructor() {
        addIcons({ close });
    }

    /**
     * Subscribes to real-time updates for `cartaoId` so redemption transitions reflect immediately.
     */
    ngOnInit(): void {
        if (this.cartaoId?.trim()) {
            this.cardSync.set(this.clienteService.observeCardById(this.cartaoId));
        }
    }

    /**
     * Closes the Firestore card listener when the modal is destroyed.
     */
    ngOnDestroy(): void {
        this.cardSync()?.unsubscribe();
        this.cardSync.set(null);
    }

    /**
     * Dismisses the modal popup.
     */
    fechar(): void {
        void this.modalCtrl.dismiss();
    }
}
