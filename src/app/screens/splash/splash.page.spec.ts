import { ComponentFixture, TestBed } from '@angular/core/testing';
import { NavController, provideIonicAngular } from '@ionic/angular';
import { Client } from '../../model/Client';
import { Store } from '../../model/Store';
import { ClienteService } from '../../services/cliente.service';
import { Firebase } from '../../services/firebase';
import { VendedorService } from '../../services/vendedor.service';
import { AUTH_CHECK_TIMEOUT_MS, SPLASH_DURATION_MS, SPLASH_FADE_OUT_MS, SplashPage } from './splash.page';

describe('SplashPage', () => {
    let fixture: ComponentFixture<SplashPage>;
    let firebaseMock: {
        isLoggedIn: ReturnType<typeof vi.fn>;
        auth: { currentUser: { providerData: Array<{ providerId: string }> } | null };
    };
    let clienteServiceMock: { getClientInfo: ReturnType<typeof vi.fn> };
    let vendedorServiceMock: { getStoreInfo: ReturnType<typeof vi.fn> };
    let navMock: { navigateRoot: ReturnType<typeof vi.fn> };

    beforeEach(async () => {
        vi.useFakeTimers();

        firebaseMock = {
            isLoggedIn: vi.fn().mockResolvedValue(false),
            auth: { currentUser: null },
        };
        clienteServiceMock = {
            getClientInfo: vi.fn().mockResolvedValue(null),
        };
        vendedorServiceMock = {
            getStoreInfo: vi.fn().mockResolvedValue(null),
        };
        navMock = {
            navigateRoot: vi.fn().mockResolvedValue(true),
        };

        await TestBed.configureTestingModule({
            imports: [SplashPage],
            providers: [
                provideIonicAngular(),
                { provide: Firebase, useValue: firebaseMock },
                { provide: ClienteService, useValue: clienteServiceMock },
                { provide: VendedorService, useValue: vendedorServiceMock },
                { provide: NavController, useValue: navMock },
            ],
        }).compileComponents();
    });

    afterEach(() => {
        fixture?.destroy();
        vi.useRealTimers();
    });

    function createComponent(): SplashPage {
        fixture = TestBed.createComponent(SplashPage);
        fixture.detectChanges();
        return fixture.componentInstance;
    }

    it('renders the logo asset and app title', () => {
        createComponent();
        const el = fixture.nativeElement as HTMLElement;
        const img = el.querySelector('img.splash-logo') as HTMLImageElement | null;
        const title = el.querySelector('h1.app-title');

        expect(img?.getAttribute('src')).toBe('assets/icon/logo-tally.svg');
        expect(title?.textContent?.trim()).toBe('Tally');
    });

    it('navigates to /login-cliente after splash when unauthenticated', async () => {
        firebaseMock.isLoggedIn.mockResolvedValue(false);
        createComponent();

        await vi.advanceTimersByTimeAsync(SPLASH_DURATION_MS);
        expect(navMock.navigateRoot).not.toHaveBeenCalled();

        await vi.advanceTimersByTimeAsync(SPLASH_FADE_OUT_MS);
        expect(navMock.navigateRoot).toHaveBeenCalledWith('/login-cliente', { animated: false });
    });

    it('navigates to /cliente when authenticated with a customer profile', async () => {
        firebaseMock.isLoggedIn.mockResolvedValue(true);
        vendedorServiceMock.getStoreInfo.mockRejectedValue(new Error('permission-denied'));
        clienteServiceMock.getClientInfo.mockResolvedValue(
            new Client('clientUid1', 'Maria Silva', 'maria@example.com')
        );
        createComponent();

        await vi.advanceTimersByTimeAsync(SPLASH_DURATION_MS);
        await vi.advanceTimersByTimeAsync(SPLASH_FADE_OUT_MS);

        expect(clienteServiceMock.getClientInfo).toHaveBeenCalledTimes(1);
        expect(navMock.navigateRoot).toHaveBeenCalledWith('/cliente', { animated: false });
    });

    it('navigates to /vendedor/cartoes when authenticated with a store profile', async () => {
        firebaseMock.isLoggedIn.mockResolvedValue(true);
        vendedorServiceMock.getStoreInfo.mockResolvedValue(
            new Store('storeUid1', 'Café Central', 10, '1 Café')
        );
        createComponent();

        await vi.advanceTimersByTimeAsync(SPLASH_DURATION_MS);
        await vi.advanceTimersByTimeAsync(SPLASH_FADE_OUT_MS);

        expect(vendedorServiceMock.getStoreInfo).toHaveBeenCalledTimes(1);
        expect(clienteServiceMock.getClientInfo).not.toHaveBeenCalled();
        expect(navMock.navigateRoot).toHaveBeenCalledWith('/vendedor/cartoes', { animated: false });
    });

    it('falls back to /login-cliente when isLoggedIn rejects', async () => {
        firebaseMock.isLoggedIn.mockRejectedValue(new Error('auth error'));
        createComponent();

        await vi.advanceTimersByTimeAsync(SPLASH_DURATION_MS);
        await vi.advanceTimersByTimeAsync(SPLASH_FADE_OUT_MS);

        expect(navMock.navigateRoot).toHaveBeenCalledWith('/login-cliente', { animated: false });
    });

    it('falls back to /login-cliente when isLoggedIn hangs past timeout', async () => {
        firebaseMock.isLoggedIn.mockReturnValue(new Promise<boolean>(() => undefined));
        createComponent();

        await vi.advanceTimersByTimeAsync(AUTH_CHECK_TIMEOUT_MS);
        await vi.advanceTimersByTimeAsync(SPLASH_FADE_OUT_MS);

        expect(navMock.navigateRoot).toHaveBeenCalledWith('/login-cliente', { animated: false });
    });

    it('cancels navigation if destroyed before splash finishes', async () => {
        firebaseMock.isLoggedIn.mockResolvedValue(false);
        createComponent();

        await vi.advanceTimersByTimeAsync(SPLASH_DURATION_MS / 2);
        fixture.destroy();
        await vi.advanceTimersByTimeAsync(SPLASH_DURATION_MS + SPLASH_FADE_OUT_MS);

        expect(navMock.navigateRoot).not.toHaveBeenCalled();
    });
});
