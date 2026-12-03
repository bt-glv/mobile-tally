import { Component, OnDestroy, OnInit, inject, signal } from '@angular/core';
import { IonContent, NavController } from '@ionic/angular';
import { ClienteService } from '../../services/cliente.service';
import { Firebase } from '../../services/firebase';
import { VendedorService } from '../../services/vendedor.service';

/** Duration (ms) the splash screen remains visible before fading out. */
export const SPLASH_DURATION_MS = 1350;

/** Duration (ms) of the splash screen fade-out transition. */
export const SPLASH_FADE_OUT_MS = 260;

/** Maximum time (ms) to wait for Firebase Auth and profile checks before falling back to login. */
export const AUTH_CHECK_TIMEOUT_MS = 1500;

/** Resolved navigation target determined by the startup auth check. */
type AuthDestination = 'vendedor' | 'cliente' | 'none';

/**
 * Initial splash screen displaying the Tally logo while checking Firebase authentication
 * and Firestore profile state to route returning customers or sellers.
 */
@Component({
    selector: 'app-splash',
    templateUrl: './splash.page.html',
    styleUrls: ['./splash.page.scss'],
    imports: [IonContent],
})
export class SplashPage implements OnInit, OnDestroy {
    private readonly firebase = inject(Firebase);
    private readonly clienteService = inject(ClienteService);
    private readonly vendedorService = inject(VendedorService);
    private readonly nav = inject(NavController);

    readonly saindo = signal(false);

    private destroyed = false;
    private timers: ReturnType<typeof setTimeout>[] = [];

    /**
     * Starts the splash display timer and background auth check.
     */
    ngOnInit(): void {
        void this.iniciarFluxo();
    }

    /**
     * Marks the component as destroyed and clears pending timers.
     */
    ngOnDestroy(): void {
        this.destroyed = true;
        for (const timer of this.timers) {
            clearTimeout(timer);
        }
        this.timers = [];
    }

    /**
     * Coordinates the splash minimum duration, auth/profile resolution, fade-out, and navigation.
     */
    private async iniciarFluxo(): Promise<void> {
        const [, destination] = await Promise.all([
            this.aguardar(SPLASH_DURATION_MS),
            this.verificarAutenticacao(),
        ]);

        if (this.destroyed) {
            return;
        }

        this.saindo.set(true);
        await this.aguardar(SPLASH_FADE_OUT_MS);

        if (this.destroyed) {
            return;
        }

        if (destination === 'vendedor') {
            await this.nav.navigateRoot('/vendedor/cartoes', { animated: false });
            return;
        }

        if (destination === 'cliente') {
            await this.nav.navigateRoot('/cliente', { animated: false });
            return;
        }

        await this.nav.navigateRoot('/login-cliente', { animated: false });
    }

    /**
     * Checks Firebase Auth state with a timeout guard and determines whether the signed-in
     * account belongs to a store or customer profile.
     *
     * @returns Resolved destination (`'vendedor'`, `'cliente'`, or `'none'`).
     */
    private async verificarAutenticacao(): Promise<AuthDestination> {
        let timeoutId: ReturnType<typeof setTimeout> | undefined;
        const timeout = new Promise<AuthDestination>((resolve) => {
            timeoutId = setTimeout(() => resolve('none'), AUTH_CHECK_TIMEOUT_MS);
            this.timers.push(timeoutId);
        });

        try {
            return await Promise.race([this.resolverDestinoAutenticado(), timeout]);
        } catch {
            return 'none';
        } finally {
            if (timeoutId !== undefined) {
                clearTimeout(timeoutId);
            }
        }
    }

    /**
     * Resolves whether the currently authenticated Firebase user is a seller or a customer.
     * Both Firestore lookups are wrapped in `try/catch` because `firebase.rules` rejects
     * cross-role profile reads with `permission-denied`.
     *
     * @returns Resolved destination (`'vendedor'`, `'cliente'`, or `'none'`).
     */
    private async resolverDestinoAutenticado(): Promise<AuthDestination> {
        const isLoggedIn = await this.firebase.isLoggedIn();
        if (!isLoggedIn) {
            return 'none';
        }

        try {
            if (await this.vendedorService.getStoreInfo()) {
                return 'vendedor';
            }
        } catch {
            // Expected permission-denied when the authenticated account is a customer.
        }

        try {
            if (await this.clienteService.getClientInfo()) {
                return 'cliente';
            }
        } catch {
            // Expected permission-denied when the authenticated account is a store.
        }

        const isGoogleUser = this.firebase.auth.currentUser?.providerData.some(
            (provider) => provider.providerId === 'google.com'
        );
        return isGoogleUser ? 'cliente' : 'none';
    }

    /**
     * Resolves after `ms` milliseconds and tracks the timer handle for cleanup on destroy.
     *
     * @param ms - Delay duration in milliseconds.
     */
    private aguardar(ms: number): Promise<void> {
        return new Promise((resolve) => {
            const timer = setTimeout(resolve, ms);
            this.timers.push(timer);
        });
    }
}
