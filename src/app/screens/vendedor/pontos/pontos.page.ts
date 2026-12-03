import { Component, ElementRef, OnDestroy, inject, signal, viewChild } from '@angular/core';
import { AlertController, IonButton, IonContent, IonIcon, ToastController } from '@ionic/angular';
import { addIcons } from 'ionicons';
import { keypadOutline, videocamOffOutline } from 'ionicons/icons';
import QrScanner from 'qr-scanner';
import { CabecalhoLojaComponent } from '../../../components/cabecalho-loja/cabecalho-loja.component';
import {
    QrInspectIntent,
    QrInspectResult,
    QrScanAction,
    VendedorService,
} from '../../../services/vendedor.service';

/** Maps rejection actions returned by `VendedorService` to alert headings. */
const REJECTION_TITLES: Partial<Record<QrScanAction, string>> = {
    expired_qr: 'QR Code expirado',
    invalid_qr: 'QR Code inválido',
    card_already_complete: 'Cartão completo',
    card_incomplete: 'Cupom inválido',
    card_already_claimed: 'Cupom inválido',
    card_not_found: 'Cupom inválido',
    client_not_found: 'Cliente não encontrado',
};

/** Maps valid inspection intents to confirmation alert headings. */
const CONFIRM_TITLES: Record<Exclude<QrInspectIntent, 'rejected'>, string> = {
    claim_card: 'Validar cupom',
    create_card: 'Novo cartão',
    add_point: 'Dar ponto',
};

/**
 * Seller scanner page that reads customer and coupon QR codes (or manually entered IDs)
 * and commits loyalty stamps or reward redemptions via `VendedorService`.
 */
@Component({
    selector: 'app-vendedor-pontos',
    templateUrl: './pontos.page.html',
    styleUrls: ['./pontos.page.scss'],
    imports: [IonContent, IonButton, IonIcon, CabecalhoLojaComponent],
})
export class PontosPage implements OnDestroy {
    private readonly vendedorService = inject(VendedorService);
    private readonly alertCtrl = inject(AlertController);
    private readonly toastCtrl = inject(ToastController);

    private readonly video = viewChild.required<ElementRef<HTMLVideoElement>>('video');
    private scanner?: QrScanner;
    private processando = false;

    /** Signals whether camera access is unavailable on the current device/browser. */
    readonly semCamera = signal(false);

    constructor() {
        addIcons({ keypadOutline, videocamOffOutline });
    }

    /**
     * Initializes and starts the QR scanner when entering the view.
     */
    async ionViewDidEnter(): Promise<void> {
        if (!this.scanner) {
            this.scanner = new QrScanner(
                this.video().nativeElement,
                (resultado) => void this.aoLer(resultado.data),
                {
                    preferredCamera: 'environment',
                    highlightScanRegion: false,
                    highlightCodeOutline: false,
                }
            );
        }

        try {
            await this.scanner.start();
            this.semCamera.set(false);
        } catch {
            this.semCamera.set(true);
        }
    }

    /**
     * Pauses the camera stream when leaving the view.
     */
    ionViewWillLeave(): void {
        this.scanner?.stop();
    }

    /**
     * Releases QR scanner camera resources on component destruction.
     */
    ngOnDestroy(): void {
        this.scanner?.destroy();
    }

    /**
     * Prompts the seller to enter a customer UID, card ID, or full Tally QR payload manually.
     */
    async digitarCodigo(): Promise<void> {
        this.scanner?.pause();

        const alerta = await this.alertCtrl.create({
            header: 'Digitar código',
            message: 'Informe o Client ID ou código do cupom exibido no app do cliente.',
            inputs: [{ name: 'codigo', type: 'text', placeholder: 'Cole o Client ID ou código do cupom' }],
            buttons: [
                { text: 'Cancelar', role: 'cancel' },
                { text: 'Continuar', role: 'confirm' },
            ],
        });
        await alerta.present();

        try {
            const { role, data } = await alerta.onDidDismiss();
            const codigo = typeof data?.values?.codigo === 'string' ? data.values.codigo.trim() : '';
            if (role === 'confirm' && codigo) {
                await this.tratarCodigo(codigo);
            }
        } finally {
            this.retomar();
        }
    }

    /**
     * Handles decoded camera QR payloads while preventing overlapping scans.
     *
     * @param texto - Raw string decoded from the QR scanner.
     */
    private async aoLer(texto: string): Promise<void> {
        if (this.processando) {
            return;
        }

        this.processando = true;
        this.scanner?.pause();

        try {
            await this.tratarCodigo(texto);
        } finally {
            this.retomar();
        }
    }

    /**
     * Resumes camera scanning after a scan dialog or manual entry completes.
     */
    private retomar(): void {
        this.processando = false;
        if (!this.semCamera()) {
            this.scanner?.start().catch(() => this.semCamera.set(true));
        }
    }

    /**
     * Performs a two-step QR inspection and confirmation flow before committing writes to Firestore.
     *
     * @param codigo - Raw QR payload or manual ID entered by the seller.
     */
    private async tratarCodigo(codigo: string): Promise<void> {
        let preview: QrInspectResult;
        try {
            preview = await this.vendedorService.inspectQrCode(codigo);
        } catch (error) {
            console.error('Failed to inspect QR code:', error);
            await this.mostrarAlerta('Erro ao validar código', 'Não foi possível consultar o Firestore.');
            return;
        }

        if (!preview.ok || preview.intent === 'rejected') {
            const titulo = (preview.action && REJECTION_TITLES[preview.action]) ?? 'Não foi possível continuar';
            await this.mostrarAlerta(titulo, preview.message);
            return;
        }

        const confirmado = await this.confirmar(CONFIRM_TITLES[preview.intent], preview.message);
        if (!confirmado) {
            return;
        }

        try {
            const resultado =
                preview.intent === 'claim_card'
                    ? await this.vendedorService.claimCardById(preview.card!.id)
                    : await this.vendedorService.addPointToClient(preview.clientId!, preview.clientName);

            if (!resultado.ok) {
                const tituloErro = REJECTION_TITLES[resultado.action] ?? 'Não foi possível concluir';
                await this.mostrarAlerta(tituloErro, resultado.message);
                return;
            }

            if (resultado.action === 'card_claimed') {
                await this.mostrarAlerta('Cupom validado com sucesso', resultado.message);
                return;
            }

            await this.avisar(resultado.message);
        } catch (error) {
            console.error('Failed to commit QR action:', error);
            await this.mostrarAlerta('Erro ao salvar', 'Não foi possível registrar a operação no Firestore.');
        }
    }

    /**
     * Displays a confirmation alert and resolves to `true` only if the seller confirms.
     *
     * @param titulo - Alert header text.
     * @param mensagem - Alert body text.
     */
    private async confirmar(titulo: string, mensagem: string): Promise<boolean> {
        const alerta = await this.alertCtrl.create({
            header: titulo,
            message: mensagem,
            buttons: [
                { text: 'Cancelar', role: 'cancel' },
                { text: 'Confirmar', role: 'confirm' },
            ],
        });
        await alerta.present();

        const { role } = await alerta.onDidDismiss();
        return role === 'confirm';
    }

    /**
     * Displays a single-button informational alert and waits until dismissed.
     *
     * @param titulo - Alert header text.
     * @param mensagem - Alert body text.
     */
    private async mostrarAlerta(titulo: string, mensagem: string): Promise<void> {
        const alerta = await this.alertCtrl.create({ header: titulo, message: mensagem, buttons: ['OK'] });
        await alerta.present();
        await alerta.onDidDismiss();
    }

    /**
     * Displays a top success toast for point additions or new card creations.
     *
     * @param mensagem - Toast text.
     */
    private async avisar(mensagem: string): Promise<void> {
        const toast = await this.toastCtrl.create({
            message: mensagem,
            duration: 3000,
            position: 'top',
            color: 'success',
        });
        await toast.present();
    }
}
