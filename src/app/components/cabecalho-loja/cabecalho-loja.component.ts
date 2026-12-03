import { Component, OnDestroy, OnInit, computed, inject, signal } from '@angular/core';
import { AlertController, IonAvatar, IonButton, IonIcon, NavController, ToastController } from '@ionic/angular';
import { addIcons } from 'ionicons';
import { logOutOutline, pencil } from 'ionicons/icons';
import { Store } from '../../model/Store';
import { DocumentSync, Firebase } from '../../services/firebase';
import { VendedorService } from '../../services/vendedor.service';
import { ThemeToggleComponent } from '../theme-toggle/theme-toggle.component';

/** Fallback banner asset displayed behind the store header. */
const DEFAULT_STORE_BANNER = 'assets/placeholders/banner-loja.svg';

/** Fallback logo asset displayed in the store header avatar. */
const DEFAULT_STORE_LOGO = 'assets/icon/logo-tally.svg';

/** Maximum character length allowed for `Store.name` in Firestore rules. */
const MAX_STORE_NAME_LENGTH = 100;

/**
 * Store header displayed across seller tabs with inline Firestore store renaming and logout controls.
 */
@Component({
    selector: 'app-cabecalho-loja',
    templateUrl: './cabecalho-loja.component.html',
    styleUrls: ['./cabecalho-loja.component.scss'],
    imports: [IonAvatar, IonButton, IonIcon, ThemeToggleComponent],
})
export class CabecalhoLojaComponent implements OnInit, OnDestroy {
    private readonly firebase = inject(Firebase);
    private readonly vendedorService = inject(VendedorService);
    private readonly alertCtrl = inject(AlertController);
    private readonly toastCtrl = inject(ToastController);
    private readonly nav = inject(NavController);

    private readonly storeSync = signal<DocumentSync<Store> | null>(null);
    private destroyed = false;

    /** Default banner background image path. */
    readonly defaultBanner = DEFAULT_STORE_BANNER;

    /** Default store logo image path. */
    readonly defaultLogo = DEFAULT_STORE_LOGO;

    /** Live-synced Firestore store profile for the currently signed-in seller. */
    readonly loja = computed(() => this.storeSync()?.data() ?? null);

    constructor() {
        addIcons({ pencil, logOutOutline });
    }

    /**
     * Subscribes to real-time updates for the authenticated store's Firestore profile.
     */
    async ngOnInit(): Promise<void> {
        const isLoggedIn = await this.firebase.isLoggedIn();
        if (!isLoggedIn || this.destroyed) {
            return;
        }

        this.storeSync.set(this.vendedorService.observeStoreInfo());
    }

    /**
     * Marks the component as destroyed and closes the store Firestore listener.
     */
    ngOnDestroy(): void {
        this.destroyed = true;
        this.encerrarSincronizacao();
    }

    /**
     * Prompts the seller to update the active store's display name in Firestore
     * and propagates the updated name to active cards.
     */
    async editarNome(): Promise<void> {
        const loja = this.loja();
        if (!loja) {
            return;
        }

        const alerta = await this.alertCtrl.create({
            header: 'Nome da loja',
            inputs: [
                {
                    name: 'nome',
                    type: 'text',
                    value: loja.name,
                    attributes: { maxlength: MAX_STORE_NAME_LENGTH },
                },
            ],
            buttons: [
                { text: 'Cancelar', role: 'cancel' },
                {
                    text: 'Salvar',
                    handler: ({ nome }: { nome: string }) => {
                        void this.salvarNome(nome);
                    },
                },
            ],
        });
        await alerta.present();
    }

    /**
     * Closes the Firestore store listener, signs out from Firebase, and navigates to `/login-vendedor`.
     */
    async sair(): Promise<void> {
        this.encerrarSincronizacao();
        await this.firebase.logout();
        await this.nav.navigateRoot('/login-vendedor');
    }

    /**
     * Persists a trimmed non-empty store display name via `VendedorService.updateStore`.
     *
     * @param nome - Raw store name submitted from the rename dialog.
     */
    private async salvarNome(nome: string): Promise<void> {
        const nomeLimpo = nome.trim();
        if (!nomeLimpo) {
            return;
        }

        try {
            await this.vendedorService.updateStore({ name: nomeLimpo });
        } catch (error) {
            console.error('Failed to update store name:', error);
            const toast = await this.toastCtrl.create({
                message: 'Não foi possível atualizar o nome da loja.',
                duration: 2500,
                position: 'top',
                color: 'danger',
            });
            await toast.present();
        }
    }

    /**
     * Unsubscribes and clears the active store Firestore listener.
     */
    private encerrarSincronizacao(): void {
        this.storeSync()?.unsubscribe();
        this.storeSync.set(null);
    }
}
