import { cacheKey } from './lib/browserDatabaseMode';
import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { User, Role, Restaurant, Order, OrderStatus, CartItem, MenuItem, Area, ReportFilters, ReportResponse, AdminDashboardAnalytics, QS_DEFAULT_HUB, Subscription, KitchenDepartment, OrderSource, CashierShift, IngredientItem, EReceiptIssue } from './src/types';
import type { FirstTimeSetupValues } from './pages/FirstTimeSetupPage';
import { supabase } from './lib/supabase';
import { expandPosSettings, fetchSettingsFromServer, syncBackofficeToDb } from './lib/sharedSettings';
import { LogOut, Sun, Moon, MapPin, LogIn, Loader2, Mail, RotateCw, Clock, AlertCircle, ShoppingBag, ChevronLeft, Menu } from 'lucide-react';
import * as offlineQueue from './lib/offlineOrdersQueue';
import { getConnectivityMonitor, destroyConnectivityMonitor, type ConnectivityStatus } from './lib/connectivityMonitor';
import { toast } from './components/Toast';
import CashierShiftModal from './components/CashierShiftModal';
import RenewalBanner from './components/RenewalBanner';
import type { ReportDownloadOptions } from './components/StandardReport';
import { isSubscriptionAccessLocked } from './lib/subscriptionService';
import { getDefaultPromotionDiscount, normalizeMenuPromotionDiscount } from './lib/menuPricing';
import { fetchIngredientItemsFromDb } from './lib/ingredientItems';
import { fetchStockItemsFromDb, saveStockItemsToDb, saveStockMovementsToDb } from './lib/stockItems';
import { cancelOrderItemsForKds, ensureKdsItemIdentities, getAggregateKdsOrderStatus } from './lib/kdsOrderState';
import { getKdsItemConfigurationKey } from './lib/kdsItemDetails';

// Keep unrelated screens out of the Back Office startup module graph.
const CustomerView = React.lazy(() => import('./pages/CustomerView'));
const AdminView = React.lazy(() => import('./pages/AdminView'));
const PosOnlyView = React.lazy(() => import('./pages/PosOnlyView'));
const KitchenDisplayPage = React.lazy(() => import('./pages/KitchenDisplayPage'));
const BackOfficePage = React.lazy(() => import('./pages/BackOfficePage'));
const LoginPage = React.lazy(() => import('./pages/LoginPage'));
const MarketingPage = React.lazy(() => import('./pages/MarketingPage'));
const CompanyPage = React.lazy(() => import('./pages/CompanyPage'));
const ComparePlansPage = React.lazy(() => import('./pages/ComparePlansPage'));
const RegisterPage = React.lazy(() => import('./pages/RegisterPage'));
const FirstTimeSetupPage = React.lazy(() => import('./pages/FirstTimeSetupPage'));
const OnlineShopPage = React.lazy(() => import('./pages/OnlineShopPage'));
const QuickServeShopPage = React.lazy(() => import('./pages/QuickServeShopPage'));
const HelpTutorialPage = React.lazy(() => import('./pages/HelpTutorialPage'));
const TableSideOrderPage = React.lazy(() => import('./pages/TableSideOrderPage'));

type BatteryStatus = {
  level: number;
  charging: boolean;
};

type BatteryManagerLike = EventTarget & BatteryStatus;

/**
 * Generate a default 3-character order code from a restaurant name.
 * Takes initials of the first 3 words, or first 3 chars if single word.
 * Always uppercase, alpha-only.
 */
const generateDefaultOrderCode = (restaurantName: string): string => {
  const cleaned = restaurantName.replace(/[^a-zA-Z\s]/g, '').trim();
  const words = cleaned.split(/\s+/).filter(Boolean);
  let code: string;
  if (words.length >= 3) {
    code = words.slice(0, 3).map(w => w[0]).join('');
  } else if (words.length === 2) {
    code = words[0][0] + words[1].substring(0, 2);
  } else {
    code = (words[0] || 'QS').substring(0, 3);
  }
  return code.toUpperCase().padEnd(3, 'X');
};

const BACK_OFFICE_DEVICE_MESSAGE = 'Back Office can only be accessed through a tablet, laptop, or desktop.';
const BACK_OFFICE_ROLES: Role[] = ['VENDOR', 'ADMIN', 'HR'];
const BACK_OFFICE_ONLY_ROLES: Role[] = ['HR'];
const SUBSCRIPTION_CACHE_KEY = cacheKey('qs_cache_subscriptions');
const SUBSCRIPTION_CHANGE_CHECK_INTERVAL_MS = 4 * 60 * 60 * 1000;
const LIVE_ORDER_POLL_INTERVAL_MS = 15 * 1000;
const LIVE_ORDER_POLLING_ROLES: Role[] = ['VENDOR', 'CASHIER', 'KITCHEN', 'ORDER_TAKER'];
const RESTAURANT_COLUMNS = 'id,name,logo,vendor_id,location_name,created_at,is_online,slug,kitchen_divisions,kitchen_enabled,settings,categories,modifiers,add_on_items';
const MENU_ITEM_COLUMNS = 'id,restaurant_id,name,description,price,image,category,is_archived,sizes,temp_options,other_variants,add_ons';
const ORDER_COLUMNS = 'id,items,total,status,timestamp,customer_id,restaurant_id,table_number,dining_type,location_name,remark,rejection_reason,rejection_note,payment_method,cashier_name,amount_received,change_amount,order_source,e_receipt_id,updated_at';
const SUBSCRIPTION_COLUMNS = 'id,restaurant_id,plan_id,pending_plan_id,status,stripe_customer_id,stripe_subscription_id,billing_interval,pending_billing_interval,pending_change_effective_at,trial_start,trial_end,current_period_start,current_period_end,cancel_at_period_end,duitnow_enabled,access_locked,access_lock_at,access_locked_at,created_at,updated_at';

const QuickServeLoader = ({ label = 'Syncing Hub' }: { label?: string }) => (
  <div className="qs-shell-loader" role="status" aria-label={`Loading QuickServe - ${label}`}>
    <div className="qs-shell-loader-inner">
      <div className="qs-shell-loader-mark">
        <img
          src="/LOGO/9.png"
          alt="QuickServe"
          className="qs-shell-loader-logo dark:hidden"
          onError={(event) => {
            event.currentTarget.src = `data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="180" height="48"><text x="0" y="34" font-family="Arial,sans-serif" font-size="28" font-weight="900" fill="%23f97316">QuickServe</text></svg>')}`;
          }}
        />
        <img
          src="/LOGO/9-dark.png"
          alt="QuickServe"
          className="qs-shell-loader-logo hidden dark:block"
          onError={(event) => {
            event.currentTarget.src = `data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="180" height="48"><text x="0" y="34" font-family="Arial,sans-serif" font-size="28" font-weight="900" fill="%23f97316">QuickServe</text></svg>')}`;
          }}
        />
      </div>
      <div className="qs-shell-loader-track" aria-hidden="true" />
      <p className="qs-shell-loader-label">{label}</p>
    </div>
  </div>
);

const getStoredRole = (): Role | null => {
  try {
    const savedUser = localStorage.getItem(cacheKey('qs_user'));
    if (savedUser) {
      const parsed = JSON.parse(savedUser) as Partial<User>;
      if (parsed.role) return parsed.role;
    }
  } catch {
    // Fall back to the legacy role key below.
  }
  return localStorage.getItem('qs_role') as Role | null;
};

const isBackOfficeOnlyRole = (role: Role | null | undefined): boolean => (
  !!role && BACK_OFFICE_ONLY_ROLES.includes(role)
);

const getLoginTargetView = (role: Role, portalMode: 'staff' | 'backoffice'): 'APP' | 'BACK_OFFICE' => (
  portalMode === 'backoffice' ? 'BACK_OFFICE' : 'APP'
);

type AppView = 'LOGIN' | 'REGISTER' | 'APP' | 'MARKETING' | 'POS' | 'BACK_OFFICE' | 'ONLINE_SHOP' | 'COMPANY' | 'COMPARE_PLANS' | 'QS_SHOP' | 'HELP';

const HOME_PATH = '/';
const COMPANY_PATH = '/our-company';
const SHOP_PATH = '/shop';
const HELP_PATH = '/help';
const PUBLIC_VIEWS = new Set<AppView>(['MARKETING', 'COMPANY', 'QS_SHOP', 'HELP', 'COMPARE_PLANS']);

const normalizePublicPath = (pathname: string): string => {
  const normalized = pathname.replace(/\/+$/, '');
  return normalized || HOME_PATH;
};

const getPublicViewFromLocation = (): AppView | null => {
  const path = normalizePublicPath(window.location.pathname);
  if (path === SHOP_PATH) return 'QS_SHOP';
  if (path === COMPANY_PATH) return 'COMPANY';
  if (path === HELP_PATH) return 'HELP';
  return null;
};

const isMobilePhoneDevice = (): boolean => {
  if (typeof window === 'undefined') return false;

  const userAgent = navigator.userAgent || '';
  const isPhoneUA = /Android.*Mobile|iPhone|iPod|Windows Phone|BlackBerry|BB10|Mobile.*Firefox|Opera Mini/i.test(userAgent);
  if (isPhoneUA) return true;

  const hasTouch = 'ontouchstart' in window || navigator.maxTouchPoints > 0 || (navigator as any).msMaxTouchPoints > 0;
  const isSmallTouchScreen = hasTouch && Math.max(window.innerWidth, window.innerHeight) <= 812;
  return isSmallTouchScreen;
};

/**
 * Resolve the order code for a restaurant. Priority:
 * 1. Custom orderCode from restaurant settings
 * 2. For QS_DEFAULT_HUB restaurants: auto-generated 3-char code from name
 * 3. For hub restaurants: the area/hub code
 * 4. Fallback: 'QS'
 */
const resolveOrderCode = (restaurant: Restaurant | undefined, areas: Area[]): string => {
  if (!restaurant) return 'QS';
  // Custom code set in settings takes top priority
  const customCode = restaurant.settings?.orderCode?.trim();
  if (customCode && customCode.length >= 2) return customCode.toUpperCase();
  // QS_DEFAULT_HUB restaurants get a unique auto-generated code
  if (restaurant.location === QS_DEFAULT_HUB) {
    return generateDefaultOrderCode(restaurant.name);
  }
  // Hub restaurants use the area code
  const area = areas.find(l => l.name === restaurant.location);
  return area?.code || 'QS';
};

const normalizeKitchenDepartments = (raw: any): KitchenDepartment[] => {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((entry: any) => {
      if (typeof entry === 'string') {
        const trimmed = entry.trim();
        return trimmed ? { name: trimmed, categories: [] } : null;
      }
      if (!entry || typeof entry !== 'object') return null;
      const name = String(entry.name || '').trim();
      if (!name) return null;
      const categories: string[] = Array.isArray(entry.categories)
        ? entry.categories
            .map((c: any) => String(c || '').trim())
        .filter((c: string) => c.length > 0)
        : [];
      return { name, categories: Array.from(new Set<string>(categories)).sort((a, b) => a.localeCompare(b)) };
    })
    .filter(Boolean) as KitchenDepartment[];
};

const getKitchenCategoryKey = (value: any): string => String(value || '').trim().replace(/\s+/g, ' ').toLowerCase();

const isKitchenEnabledForRouting = (restaurant: Restaurant | undefined): boolean => (
  restaurant?.kitchenEnabled === true
);

const hasInstalledLiveOrderFeature = (restaurant: Restaurant | undefined): boolean => {
  const features = restaurant?.settings?.features;
  return features?.qrEnabled === true
    || features?.tablesideOrderingEnabled === true
    || features?.onlineShopEnabled === true
    || isKitchenEnabledForRouting(restaurant);
};

const withInitialKitchenItemStatuses = (restaurant: Restaurant | undefined, items: CartItem[]): CartItem[] => {
  const kitchenEnabled = isKitchenEnabledForRouting(restaurant);
  const departments = normalizeKitchenDepartments(restaurant?.kitchenDivisions);
  const routedCategoryKeys = new Set(
    departments.flatMap(department => department.categories.map(getKitchenCategoryKey)).filter(Boolean),
  );

  return ensureKdsItemIdentities(items.map(item => {
    const kdsRouted = kitchenEnabled
      && (departments.length === 0 || routedCategoryKeys.has(getKitchenCategoryKey(item.category)));
    return {
      ...item,
      kdsRouted,
      status: !kitchenEnabled
        ? OrderStatus.ONGOING
        : kdsRouted ? OrderStatus.PENDING : OrderStatus.SERVED,
    };
  }));
};

const getAggregateKitchenOrderStatus = (items: CartItem[]): OrderStatus =>
  getAggregateKdsOrderStatus(items, OrderStatus.ONGOING);

const getInitialKitchenOrderStatus = (items: CartItem[]): OrderStatus => getAggregateKitchenOrderStatus(items);

const getFreshRestaurantForOrderRouting = async (
  restaurantId: string,
  cachedRestaurant: Restaurant | undefined,
): Promise<Restaurant | undefined> => {
  const fallback: Restaurant | undefined = cachedRestaurant
    ? {
        ...cachedRestaurant,
        kitchenEnabled: false,
        settings: {
          ...(cachedRestaurant.settings || {}),
          features: {
            ...(cachedRestaurant.settings?.features || {}),
            kitchenEnabled: false,
          },
        },
      }
    : undefined;

  try {
    const result = await withTimeout(
      supabase
        .from('restaurants')
        .select('kitchen_enabled,settings,kitchen_divisions,name')
        .eq('id', restaurantId)
        .single(),
      5000,
    );
    if (!result?.data || result.error) return fallback;

    const data = result.data as any;
    const rawSettings = typeof data.settings === 'string'
      ? JSON.parse(data.settings)
      : (data.settings || {});

    return {
      ...(cachedRestaurant || {} as Restaurant),
      id: restaurantId,
      name: cachedRestaurant?.name || data.name || '',
      kitchenEnabled: data.kitchen_enabled === true,
      kitchenDivisions: normalizeKitchenDepartments(data.kitchen_divisions),
      settings: expandPosSettings(rawSettings, cachedRestaurant?.name || data.name || ''),
    };
  } catch (error) {
    console.warn('Could not refresh Kitchen routing state; keeping the order Ongoing.', error);
    return fallback;
  }
};

function withTimeout<T>(promise: PromiseLike<T>, ms: number): Promise<T | null> {
  return new Promise<T | null>((resolve) => {
    const timerId = setTimeout(() => resolve(null), ms);
    Promise.resolve(promise).then(
      (value) => { clearTimeout(timerId); resolve(value); },
      () => { clearTimeout(timerId); resolve(null); }
    );
  });
}

const precacheBasicPwaShell = () => {
  if (!('serviceWorker' in navigator)) return;

  navigator.serviceWorker.ready
    .then((registration) => {
      const worker = registration.active || navigator.serviceWorker.controller;
      worker?.postMessage({ type: 'PRECACHE_BASIC_PWA' });
    })
    .catch(() => undefined);
};

const App: React.FC = () => {
  const [adminMenuOpen, setAdminMenuOpen] = useState(false);
  // --- HYDRATED STATE ---
  const [allUsers, setAllUsers] = useState<User[]>(() => {
    try {
      const saved = localStorage.getItem(cacheKey('qs_cache_users'));
      return saved ? JSON.parse(saved) : [];
    } catch { return []; }
  });
  
  const [restaurants, setRestaurants] = useState<Restaurant[]>(() => {
    try {
      const saved = localStorage.getItem(cacheKey('qs_cache_restaurants'));
      let res: Restaurant[] = saved ? JSON.parse(saved) : [];
      // Merge with local settings and expand any compressed delta from DB.
      return res.map(r => {
        const localSettings = localStorage.getItem(`qs_settings_${r.id}`);
        if (localSettings) {
          const parsed = JSON.parse(localSettings);
          return { ...r, settings: expandPosSettings(parsed, r.name) };
        }
        return r;
      });
    } catch { return []; }
  });
  const [hydratedRestaurantSettingsId, setHydratedRestaurantSettingsId] = useState<string | null>(null);
  
  const [orders, setOrders] = useState<Order[]>(() => {
    try {
      const saved = localStorage.getItem(cacheKey('qs_cache_orders'));
      return saved ? JSON.parse(saved) : [];
    } catch { return []; }
  });
  
  const [locations, setLocations] = useState<Area[]>(() => {
    try {
      const saved = localStorage.getItem(cacheKey('qs_cache_locations'));
      return saved ? JSON.parse(saved) : [];
    } catch { return []; }
  });

  const restaurantsRef = useRef<Restaurant[]>(restaurants);
  const locationsRef = useRef<Area[]>(locations);

  useEffect(() => {
    restaurantsRef.current = restaurants;
  }, [restaurants]);

  useEffect(() => {
    locationsRef.current = locations;
  }, [locations]);

  const [vendorSubscriptions, setVendorSubscriptions] = useState<Record<string, Subscription>>(() => {
    try {
      const saved = localStorage.getItem(SUBSCRIPTION_CACHE_KEY);
      const parsed = saved ? JSON.parse(saved) : null;
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch {
      return {};
    }
  });
  const vendorSubscriptionsRef = useRef<Record<string, Subscription>>(vendorSubscriptions);

  useEffect(() => {
    vendorSubscriptionsRef.current = vendorSubscriptions;
    try {
      localStorage.setItem(SUBSCRIPTION_CACHE_KEY, JSON.stringify(vendorSubscriptions));
    } catch {
      // Subscription access still works in memory when storage is unavailable.
    }
  }, [vendorSubscriptions]);

  const [isLoading, setIsLoading] = useState(() => {
    try {
      const params = new URLSearchParams(window.location.search);
      const savedView = localStorage.getItem(cacheKey('qs_view'));
      const publicPathView = getPublicViewFromLocation();
      // If marketing, we don't need to load anything initially
      if (publicPathView || params.get('shop') || params.get('help')) return false;
      if (!savedView && !params.get('loc')) return false;

      const hasRes = localStorage.getItem(cacheKey('qs_cache_restaurants'));
      const hasLoc = localStorage.getItem(cacheKey('qs_cache_locations'));
      return !(hasRes && hasLoc);
    } catch { return true; }
  });

  const [lastSyncTime, setLastSyncTime] = useState<Date>(new Date());
  const lastSyncTimeRef = useRef(lastSyncTime);
  
  // --- STATUS PRIORITY (prevents stale realtime events from regressing order status) ---
  const STATUS_PRIORITY: Record<string, number> = {
    [OrderStatus.PENDING]: 0,
    [OrderStatus.ONGOING]: 1,
    [OrderStatus.PREPARING]: 2,
    [OrderStatus.SERVED]: 3,
    [OrderStatus.COMPLETED]: 4,
    [OrderStatus.CANCELLED]: 4,
  };

  // --- TRANSACTION LOCKS ---
  const lockedOrderIds = useRef<Set<string>>(new Set());
  const isStatusLocked = useRef<boolean>(false);
  const isFetchingRef = useRef(false);
  const isSyncingOfflineOrdersRef = useRef(false);
  const appInitializationKeyRef = useRef('');
  const orderTrackerInitializationKeyRef = useRef('');
  const accessReconciliationKeyRef = useRef('');
  const lastOrderTimestampRef = useRef<number>(0);
  const syncOfflineOrdersRef = useRef<() => Promise<void>>(async () => {});
  
  const [currentUser, setCurrentUser] = useState<User | null>(() => {
    try {
      const saved = localStorage.getItem(cacheKey('qs_user'));
      return saved ? JSON.parse(saved) : null;
    } catch (e) { return null; }
  });
  
  const [currentRole, setCurrentRole] = useState<Role | null>(() => {
    return getStoredRole();
  });
  
  const [globalError, setGlobalError] = useState<{
    message: string;
    stack?: string;
    timestamp: number;
  } | null>(null);

  // Global error handler
  useEffect(() => {
    const handleError = (event: ErrorEvent) => {
      console.error('GLOBAL ERROR CAUGHT:', event.error);
      setGlobalError({
        message: event.message || 'Unknown error occurred',
        stack: event.error?.stack,
        timestamp: Date.now(),
      });
    };

    const handleUnhandledRejection = (event: PromiseRejectionEvent) => {
      console.error('UNHANDLED PROMISE REJECTION:', event.reason);
      setGlobalError({
        message: String(event.reason?.message || event.reason || 'Unhandled promise rejection'),
        stack: event.reason?.stack,
        timestamp: Date.now(),
      });
    };

    window.addEventListener('error', handleError);
    window.addEventListener('unhandledrejection', handleUnhandledRejection);
    return () => {
      window.removeEventListener('error', handleError);
      window.removeEventListener('unhandledrejection', handleUnhandledRejection);
    };
  }, []);

  // Keep syncOfflineOrders ref up to date so event listeners always call the latest version
  useEffect(() => { syncOfflineOrdersRef.current = syncOfflineOrders; });

  // Fix PWA / Chrome refresh viewport height bug.
  // CSS 100vh/100dvh can report a stale value on refresh in installed PWAs.
  // Reading from visualViewport gives the real pixel height and sets a CSS
  // variable that the layout uses instead of any CSS viewport unit.
  useEffect(() => {
    const setAppHeight = () => {
      const h = window.visualViewport?.height ?? window.innerHeight;
      document.documentElement.style.setProperty('--app-height', `${h}px`);
    };
    setAppHeight();
    window.visualViewport?.addEventListener('resize', setAppHeight);
    window.addEventListener('resize', setAppHeight);
    return () => {
      window.visualViewport?.removeEventListener('resize', setAppHeight);
      window.removeEventListener('resize', setAppHeight);
    };
  }, [])

  // Online/Offline status listener with connectivity monitor
  useEffect(() => {
    // Get the connectivity monitor instance
    const monitor = getConnectivityMonitor();
    let isMounted = true;
    setConnectivityStatus(monitor.getStatus());

    // Subscribe to connectivity changes
    const unsubscribeMonitor = monitor.subscribe((isOnlineNow, status) => {
      console.log('[App] Connectivity status changed:', isOnlineNow);
      setIsOnline(isOnlineNow);
      setConnectivityStatus(status);
      if (isOnlineNow) {
        // Try to sync offline orders when back online
        console.log('[App] Going online, triggering sync of offline orders');
        syncOfflineOrdersRef.current();
      }
    });

    // Also keep the native event listeners as a backup
    const unsubscribeNative = offlineQueue.onOnlineStatusChange((isOnlineNow) => {
      console.log('[App] Native online/offline event:', isOnlineNow);
      setIsOnline(isOnlineNow);
      if (!isOnlineNow) {
        setConnectivityStatus({ isOnline: false, quality: 'offline', latencyMs: null });
      }
      if (isOnlineNow) {
        syncOfflineOrdersRef.current();
      }
    });

    // Update pending count on mount
    const pendingCount = offlineQueue.getUnsyncedOrders().length;
    setPendingOfflineOrdersCount(pendingCount);
    console.log('[App] Mounted with pending orders:', pendingCount);

    // Verify the initial status instead of trusting navigator.onLine during app boot.
    // Some browsers/PWAs can briefly report offline on a fresh login despite a
    // working connection, which showed a confusing offline banner until refresh.
    monitor.forceCheck().then((isOnlineNow) => {
      if (!isMounted) return;
      setIsOnline(isOnlineNow);
      setConnectivityStatus(monitor.getStatus());
      if (isOnlineNow && pendingCount > 0) {
        console.log('[App] Initial connectivity verified online, triggering sync');
        syncOfflineOrdersRef.current();
      }
    });

    // Cleanup function
    return () => {
      isMounted = false;
      unsubscribeMonitor();
      unsubscribeNative();
    };
  }, []);

  useEffect(() => {
    const nav = navigator as Navigator & {
      getBattery?: () => Promise<BatteryManagerLike>;
    };
    if (!nav.getBattery) return;

    let battery: BatteryManagerLike | null = null;
    let isMounted = true;

    const updateBattery = () => {
      if (!battery || !isMounted) return;
      setBatteryStatus({
        level: battery.level,
        charging: battery.charging,
      });
    };

    nav.getBattery()
      .then((manager) => {
        if (!isMounted) return;
        battery = manager;
        updateBattery();
        battery.addEventListener('levelchange', updateBattery);
        battery.addEventListener('chargingchange', updateBattery);
      })
      .catch(() => {
        if (isMounted) setBatteryStatus(null);
      });

    return () => {
      isMounted = false;
      if (battery) {
        battery.removeEventListener('levelchange', updateBattery);
        battery.removeEventListener('chargingchange', updateBattery);
      }
    };
  }, []);
  
  // Capture Stripe redirect params ONCE before any state initializer clears the URL
  const stripeRedirectRef = useRef(() => {
    const params = new URLSearchParams(window.location.search);
    const payment = params.get('payment');
    const source = params.get('source');
    const checkoutSessionId = params.get('checkout_session_id');
    const setup = params.get('setup');
    if (payment || setup) {
      window.history.replaceState({}, '', window.location.pathname);
    }
    // Flag PosOnlyView to open on BILLING tab after redirect
    if ((payment && (source === 'upgrade' || source === 'wallet_topup')) || setup) {
      localStorage.setItem('qs_return_tab', 'BILLING');
    }
    if (payment && source === 'wallet_topup') {
      localStorage.setItem('qs_wallet_billing_subtab', 'WALLET');
    }
    return { payment, source, checkoutSessionId, setup };
  });
  const [stripeRedirect] = useState(() => stripeRedirectRef.current());

  const [onlineShopSlug, setOnlineShopSlug] = useState<string | null>(null);
  const [view, setView] = useState<AppView>(() => {
    const savedView = localStorage.getItem(cacheKey('qs_view')) as any;
    const storedRole = getStoredRole();
    const publicPathView = getPublicViewFromLocation();
    
    // Handle Stripe payment redirect
    if (stripeRedirect.payment === 'success') {
      if (stripeRedirect.source === 'upgrade' || stripeRedirect.source === 'wallet_topup') {
        return savedView || 'APP';
      }
      return 'APP';
    }
    if (stripeRedirect.payment === 'cancelled') {
      if (stripeRedirect.source === 'upgrade' || stripeRedirect.source === 'wallet_topup') {
        return savedView || 'APP';
      }
      return 'LOGIN';
    }
    // Handle Stripe card setup redirect — stay on current view
    if (stripeRedirect.setup) {
      return savedView || 'APP';
    }

    if (publicPathView) {
      return publicPathView;
    }

    if (isBackOfficeOnlyRole(storedRole)) {
      return 'BACK_OFFICE';
    }

    // If no session and no params, show marketing page as the first impression
    const params = new URLSearchParams(window.location.search);
    if (params.get('shop')) {
      return 'QS_SHOP';
    }
    if (params.get('help')) {
      return 'HELP';
    }
    if (!savedView && !params.get('loc')) {
      return 'MARKETING';
    }

    return savedView || 'MARKETING';
  });

  const establishUserSession = useCallback((user: User, targetView: 'APP' | 'BACK_OFFICE' = 'APP') => {
    setIsLoading(true);
    setHydratedRestaurantSettingsId(null);
    setCurrentUser(user);
    setCurrentRole(user.role);
    setView(targetView);
    localStorage.setItem(cacheKey('qs_user'), JSON.stringify(user));
    localStorage.setItem('qs_role', user.role);
    localStorage.setItem(cacheKey('qs_view'), targetView);
    precacheBasicPwaShell();
  }, []);

  const viewRef = useRef<AppView>(view);

  useEffect(() => {
    viewRef.current = view;
  }, [view]);

  useEffect(() => {
    const handlePublicPopState = () => {
      const publicPathView = getPublicViewFromLocation();
      if (publicPathView) {
        setView(publicPathView);
        return;
      }
      if (PUBLIC_VIEWS.has(viewRef.current)) {
        setView('MARKETING');
      }
    };

    window.addEventListener('popstate', handlePublicPopState);
    return () => window.removeEventListener('popstate', handlePublicPopState);
  }, []);

  useEffect(() => {
    if (!currentUser) return;
    if (view === 'APP' || view === 'BACK_OFFICE') {
      localStorage.setItem(cacheKey('qs_view'), view);
    }
  }, [currentUser, view]);

  useEffect(() => {
    if (!isBackOfficeOnlyRole(currentUser?.role) || view === 'BACK_OFFICE') return;
    setView('BACK_OFFICE');
    localStorage.setItem(cacheKey('qs_view'), 'BACK_OFFICE');
  }, [currentUser?.role, view]);

  useEffect(() => {
    if (view !== 'BACK_OFFICE' || !isMobilePhoneDevice()) return;
    if (isBackOfficeOnlyRole(currentRole)) return;
    toast(BACK_OFFICE_DEVICE_MESSAGE, 'warning');
    setView('APP');
  }, [currentRole, view]);

  // Show toast for Stripe payment redirect on mount
  useEffect(() => {
    const refreshPlanState = async () => {
      await Promise.all([fetchSubscriptions(), fetchRestaurants()]);
    };

    if (stripeRedirect.payment === 'success') {
      if (stripeRedirect.source === 'upgrade') {
        const syncAfterCheckout = async () => {
          if (stripeRedirect.checkoutSessionId) {
            toast('Verifying payment for plan update...', 'info');
            try {
              const res = await fetch(stripeRedirect.checkoutSessionId.startsWith('tp_') ? '/api/toyyibpay?action=confirm' : '/api/stripe/confirm-checkout', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ checkoutSessionId: stripeRedirect.checkoutSessionId }),
              });
              const data = await res.json();
              if (!res.ok) {
                throw new Error(data?.error || 'Unable to sync plan update.');
              }
              await refreshPlanState();
              const planLabel = (data?.planId || 'new').toString().replace('_', ' ').toUpperCase();
              toast(`Plan updated to ${planLabel}.`, 'success');
              return;
            } catch (err) {
              console.error('Post-checkout sync failed:', err);
            }
          }

          // Fallback path when no session id is present or confirmation fails.
          await refreshPlanState();
          toast('Payment not confirmed. Check your history before retrying.', 'warning');
        };

        syncAfterCheckout();
      } else if (stripeRedirect.source === 'wallet_topup') {
        const confirmWalletTopup = async () => {
          if (stripeRedirect.checkoutSessionId) {
            toast('Verifying payment for wallet top up...', 'info');
            try {
              const res = await fetch(stripeRedirect.checkoutSessionId.startsWith('tp_') ? '/api/toyyibpay?action=confirm' : '/api/stripe/confirm-checkout', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ checkoutSessionId: stripeRedirect.checkoutSessionId }),
              });
              const data = await res.json();
              if (!res.ok) {
                throw new Error(data?.error || 'Unable to confirm wallet top up.');
              }
              await refreshPlanState();
              const amountLabel = typeof data?.amount === 'number'
                ? `RM ${data.amount.toFixed(2)}`
                : 'your amount';
              toast(`Wallet topped up successfully with ${amountLabel}.`, 'success');
              return;
            } catch (err) {
              console.error('Wallet top-up confirm-checkout failed:', err);
            }
          }

          toast('Payment not confirmed. Check your history before retrying.', 'warning');
        };

        confirmWalletTopup();
      } else {
        // New registration: confirm checkout to activate the account
        const activateAfterRegistration = async () => {
          if (stripeRedirect.checkoutSessionId) {
            toast('Activating your account...', 'info');
            try {
              const res = await fetch(stripeRedirect.checkoutSessionId.startsWith('tp_') ? '/api/toyyibpay?action=confirm' : '/api/stripe/confirm-checkout', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ checkoutSessionId: stripeRedirect.checkoutSessionId, includeUser: true }),
              });
              const data = await res.json();
              if (res.ok && data?.user) {
                establishUserSession(data.user, 'APP');
                toast('Your account is active! Let’s set up your store.', 'success');
                return;
              }
              console.error('Registration confirm-checkout failed:', data?.error);
            } catch (err) {
              console.error('Registration confirm-checkout error:', err);
            }
          }
          // Fallback: webhook may still activate the account
          toast('Your free trial is active! Log in to get started.', 'success');
          setView('LOGIN');
        };
        activateAfterRegistration();
      }
    } else if (stripeRedirect.payment === 'cancelled') {
      if (stripeRedirect.source === 'upgrade') {
        toast('Checkout was cancelled. You can try again anytime.', 'warning');
      } else if (stripeRedirect.source === 'wallet_topup') {
        toast('Wallet top up was cancelled.', 'warning');
      } else {
        toast('Card setup was cancelled. You can try again by registering.', 'error');
        setView('LOGIN');
      }
    } else if (stripeRedirect.setup === 'success') {
      toast('Card added successfully!', 'success');
      refreshPlanState();
    } else if (stripeRedirect.setup === 'cancelled') {
      toast('Card setup was cancelled. You can try again from the Billing page.', 'warning');
    }
  }, []);
  
  const [sessionLocation, setSessionLocation] = useState<string | null>(() => {
    return localStorage.getItem('qs_session_location');
  });
  
  const [sessionTable, setSessionTable] = useState<string | null>(() => {
    return localStorage.getItem('qs_session_table');
  });

  const [sessionRestaurantId, setSessionRestaurantId] = useState<string | null>(() => {
    return localStorage.getItem('qs_session_restaurant_id');
  });

  const [sessionRestaurantSlug, setSessionRestaurantSlug] = useState<string | null>(() => {
    return localStorage.getItem('qs_session_restaurant_slug');
  });

  const [cart, setCart] = useState<CartItem[]>([]);
  const [isDarkMode, setIsDarkMode] = useState(() => {
    return localStorage.getItem('theme') === 'dark' || 
      (!localStorage.getItem('theme') && window.matchMedia('(prefers-color-scheme: dark)').matches);
  });

  const [isOnline, setIsOnline] = useState(true);
  const [connectivityStatus, setConnectivityStatus] = useState<ConnectivityStatus>({
    isOnline: true,
    quality: 'slow',
    latencyMs: null,
  });
  const [batteryStatus, setBatteryStatus] = useState<BatteryStatus | null>(null);
  const [pendingOfflineOrdersCount, setPendingOfflineOrdersCount] = useState(0);

  // Announcements / Mail state
  const [announcements, setAnnouncements] = useState<Array<{id: string; title: string; body: string; category: string; created_at: string; is_read: boolean}>>([]);
  const [announcementsLoading, setAnnouncementsLoading] = useState(false);
  const [openMailInPOS, setOpenMailInPOS] = useState(false);
  const [openBillingInPOS, setOpenBillingInPOS] = useState(false);
  const [showTemporaryFirstTimeSetup, setShowTemporaryFirstTimeSetup] = useState(false);
  const [comparePlansOrigin, setComparePlansOrigin] = useState<'PUBLIC' | 'POS_BILLING'>('PUBLIC');
  const announcementFetchRef = useRef<{
    restaurantId: string;
    lastFetchedAt: number;
    promise: Promise<void> | null;
  }>({ restaurantId: '', lastFetchedAt: 0, promise: null });

  const fetchAnnouncements = useCallback((restaurantId?: string, force = false): Promise<void> => {
    const rid = restaurantId || currentUser?.restaurantId;
    if (!rid) return Promise.resolve();

    const previous = announcementFetchRef.current;
    if (previous.restaurantId === rid && previous.promise) return previous.promise;
    if (!force && previous.restaurantId === rid && Date.now() - previous.lastFetchedAt < 60_000) {
      return Promise.resolve();
    }

    setAnnouncementsLoading(true);
    const request = (async () => {
      try {
      // Find the restaurant's hub/location for filtering
      const currentRes = restaurantsRef.current.find(r => r.id === rid);
      const hubName = currentRes?.location || '';

      let itemsQuery = supabase
        .from('announcements')
        .select('id, title, body, category, created_at, hub, restaurant_id')
        .eq('is_active', true)
        .in('restaurant_id', ['all', rid]);
      if (hubName) itemsQuery = itemsQuery.in('hub', ['all', hubName]);

      const { data: items } = await itemsQuery
        .order('created_at', { ascending: false });
      if (!items) { setAnnouncements([]); return; }

      // Filter announcements by hub and restaurant targeting
      const filtered = items.filter((a: any) => {
        const hubMatch = a.hub === 'all' || a.hub === hubName;
        const restMatch = a.restaurant_id === 'all' || a.restaurant_id === rid;
        return hubMatch && restMatch;
      });

      // Filter out announcements cleared by the user
      const clearedAt = localStorage.getItem(`qs_mail_cleared_${rid}`);
      const deletedIds = new Set(JSON.parse(localStorage.getItem(`qs_mail_deleted_${rid}`) || '[]'));
      const visibleItems = clearedAt
        ? filtered.filter((a: any) => new Date(a.created_at) > new Date(clearedAt) && !deletedIds.has(a.id))
        : filtered.filter((a: any) => !deletedIds.has(a.id));

      if (visibleItems.length === 0) {
        setAnnouncements([]);
        return;
      }

      const { data: reads } = await supabase
        .from('announcement_reads')
        .select('announcement_id')
        .eq('restaurant_id', rid)
        .in('announcement_id', visibleItems.map((item: any) => item.id));
      const readIds = new Set((reads || []).map((r: any) => r.announcement_id));
      setAnnouncements(visibleItems.map((a: any) => ({ ...a, is_read: readIds.has(a.id) })));
      } catch {
        setAnnouncements([]);
      } finally {
        setAnnouncementsLoading(false);
      }
    })();

    const trackedRequest = request.finally(() => {
      if (announcementFetchRef.current.promise === trackedRequest) {
        announcementFetchRef.current = { restaurantId: rid, lastFetchedAt: Date.now(), promise: null };
      }
    });
    announcementFetchRef.current = { restaurantId: rid, lastFetchedAt: previous.lastFetchedAt, promise: trackedRequest };
    return trackedRequest;
  }, [currentUser?.restaurantId]);

  const markAnnouncementRead = async (announcementId: string) => {
    const rid = currentUser?.restaurantId;
    if (!rid) return;
    await supabase.from('announcement_reads').upsert(
      { announcement_id: announcementId, restaurant_id: rid },
      { onConflict: 'announcement_id,restaurant_id' }
    );
    setAnnouncements(prev => prev.map(a => a.id === announcementId ? { ...a, is_read: true } : a));
  };

  const markAllAnnouncementsRead = async () => {
    const rid = currentUser?.restaurantId;
    if (!rid) return;
    const unread = announcements.filter(a => !a.is_read);
    if (unread.length === 0) return;
    const rows = unread.map(a => ({ announcement_id: a.id, restaurant_id: rid }));
    await supabase.from('announcement_reads').upsert(rows, { onConflict: 'announcement_id,restaurant_id' });
    setAnnouncements(prev => prev.map(a => ({ ...a, is_read: true })));
  };

  const clearAnnouncements = async () => {
    // Mark all as read first, then store cleared timestamp so they don't reappear
    const rid = currentUser?.restaurantId;
    if (rid) {
      const unread = announcements.filter(a => !a.is_read);
      if (unread.length > 0) {
        const rows = unread.map(a => ({ announcement_id: a.id, restaurant_id: rid }));
        await supabase.from('announcement_reads').upsert(rows, { onConflict: 'announcement_id,restaurant_id' });
      }
      localStorage.setItem(`qs_mail_cleared_${rid}`, new Date().toISOString());
    }
    setAnnouncements([]);
  };

  const deleteAnnouncement = async (announcementId: string) => {
    const rid = currentUser?.restaurantId;
    if (!rid) return;
    const storageKey = `qs_mail_deleted_${rid}`;
    const deletedIds = new Set<string>(JSON.parse(localStorage.getItem(storageKey) || '[]'));
    deletedIds.add(announcementId);
    localStorage.setItem(storageKey, JSON.stringify(Array.from(deletedIds)));
    setAnnouncements(prev => prev.filter(a => a.id !== announcementId));
  };

  const unreadMailCount = announcements.filter(a => !a.is_read).length;

  // ─── Cashier Shift Management ───
  const [activeShift, setActiveShift] = useState<CashierShift | null>(null);
  const [showShiftModal, setShowShiftModal] = useState(false);
  const [showLogoutConfirm, setShowLogoutConfirm] = useState(false);
  const [showLoginShiftPrompt, setShowLoginShiftPrompt] = useState(false);
  const [showOtherUserShiftAlert, setShowOtherUserShiftAlert] = useState<string | null>(null); // holds other user's name
  const [showOwnShiftActive, setShowOwnShiftActive] = useState(false); // user's own shift is still open

  const getShiftCacheKey = useCallback((restaurantId?: string, cashierName?: string) => {
    if (!restaurantId || !cashierName) return null;
    return `qs_active_shift_${restaurantId}_${cashierName}`;
  }, []);

  const readCachedActiveShift = useCallback((restaurantId?: string, cashierName?: string): CashierShift | null => {
    const key = getShiftCacheKey(restaurantId, cashierName);
    if (!key) return null;
    try {
      const raw = localStorage.getItem(key);
      if (!raw) return null;
      const parsed = JSON.parse(raw) as CashierShift | null;
      if (parsed && parsed.status === 'open') return parsed;
      return null;
    } catch {
      return null;
    }
  }, [getShiftCacheKey]);

  const writeCachedActiveShift = useCallback((restaurantId?: string, cashierName?: string, shift?: CashierShift | null) => {
    const key = getShiftCacheKey(restaurantId, cashierName);
    if (!key) return;
    try {
      if (shift && shift.status === 'open') localStorage.setItem(key, JSON.stringify(shift));
      else localStorage.removeItem(key);
    } catch {
      // ignore storage errors
    }
  }, [getShiftCacheKey]);

  const isShiftFeatureEnabledForRestaurant = useCallback((restaurantId?: string) => {
    if (!restaurantId) return false;
    try {
      const cached = localStorage.getItem(`qs_settings_${restaurantId}`);
      if (cached) {
        const parsed = JSON.parse(cached);
        if (parsed?.features?.shiftEnabled === true) return true;
      }
    } catch {
      // ignore cache parse issues and fall back to in-memory restaurant data
    }
    return restaurants.find(r => r.id === restaurantId)?.settings?.features?.shiftEnabled === true;
  }, [restaurants]);

  // Fetch active shift on login
  useEffect(() => {
    if (!currentUser?.restaurantId || !currentUser?.username || (currentRole !== 'VENDOR' && currentRole !== 'CASHIER')) {
      setActiveShift(null);
      return;
    }
    // Keep the cached/open POS shift intact while Back Office is displayed.
    if (view !== 'APP') return;

    // Hydrate immediately from cache so refresh while offline keeps shift status.
    const cachedShift = readCachedActiveShift(currentUser.restaurantId, currentUser.username);
    if (cachedShift) setActiveShift(cachedShift);

    (async () => {
      try {
        const { data, error } = await supabase
          .from('cashier_shifts')
          .select('*')
          .eq('restaurant_id', currentUser.restaurantId!)
          .eq('cashier_name', currentUser.username)
          .eq('status', 'open')
          .order('opened_at', { ascending: false })
          .limit(1);

        // If request failed (commonly offline), do not override cached shift.
        if (error) return;

        if (data && data.length > 0) {
          const latest = data[0] as CashierShift;
          setActiveShift(latest);
          writeCachedActiveShift(currentUser.restaurantId, currentUser.username, latest);
        } else {
          // Avoid clearing an active cached shift when device is offline/unstable.
          if (!navigator.onLine && cachedShift) return;
          setActiveShift(null);
          writeCachedActiveShift(currentUser.restaurantId, currentUser.username, null);
        }
      } catch { /* ignore */ }
    })();
  }, [currentUser?.restaurantId, currentUser?.username, currentRole, view, readCachedActiveShift, writeCachedActiveShift]);

  useEffect(() => {
    if (!currentUser?.restaurantId || !currentUser?.username) return;
    writeCachedActiveShift(currentUser.restaurantId, currentUser.username, activeShift);
  }, [activeShift, currentUser?.restaurantId, currentUser?.username, writeCachedActiveShift]);

  const persistCache = (key: string, data: any) => {
    try {
      localStorage.setItem(key, JSON.stringify(data));
    } catch (e) {
      console.warn("Storage quota exceeded.");
    }
  };

  const parseTimestamp = (ts: any): number => {
    if (!ts) return Date.now();
    if (typeof ts === 'string') {
      if (/^\d+$/.test(ts)) return parseInt(ts, 10);
      const date = new Date(ts);
      const time = date.getTime();
      return isNaN(time) ? Date.now() : time;
    }
    if (typeof ts === 'number') return ts;
    if (typeof ts === 'bigint') return Number(ts);
    return Date.now();
  };

  const rememberKnownOrderId = useCallback((
    restaurantId: string | undefined,
    orderId: string,
    restaurantList: Restaurant[] = restaurantsRef.current,
    areaList: Area[] = locationsRef.current
  ) => {
    const restaurant = restaurantList.find(r => r.id === restaurantId);
    const code = resolveOrderCode(restaurant, areaList);
    offlineQueue.rememberOrderId(code, orderId);
  }, []);

  const fetchUsers = useCallback(async () => {
    // Only fetch users if the user is an admin
    if (currentRole !== 'ADMIN') return;
    
    const [result, profileResult] = await Promise.all([
      withTimeout(supabase.from('users').select('id, username, role, restaurant_id, is_active, email, phone, kitchen_categories'), 6000),
      withTimeout(supabase.from('staff_profiles').select('user_id, full_name, preferred_name'), 6000),
    ]);
    if (!result) return;
    const { data, error } = result;
    const profiles = profileResult?.data || [];
    const profileByUserId = new Map(profiles.map(profile => [profile.user_id, profile]));
    if (!error && data) {
      const mapped = data.map(u => ({
        id: u.id, 
        username: u.username, 
        name: profileByUserId.get(u.id)?.preferred_name || profileByUserId.get(u.id)?.full_name || undefined,
        role: u.role as Role,
        restaurantId: u.restaurant_id,
        isActive: u.is_active, 
        email: u.email, 
        phone: u.phone,
        kitchenCategories: u.kitchen_categories || undefined,
      }));
      setAllUsers(mapped);
      persistCache(cacheKey('qs_cache_users'), mapped);
    }
  }, [currentRole]);

  const fetchLocations = useCallback(async () => {
    const result = await withTimeout(supabase.from('areas').select('*').order('name'), 6000);
    if (!result) return;
    const { data, error } = result;
    if (!error && data) {
      const mapped = data.map(l => ({
        id: l.id, name: l.name, city: l.city, state: l.state, code: l.code, isActive: l.is_active ?? true
      }));
      setLocations(mapped);
      persistCache(cacheKey('qs_cache_locations'), mapped);
    }
  }, []);

  const fetchRestaurants = useCallback(async () => {
    if (isStatusLocked.current || !currentRole) return;
    
    let query = supabase.from('restaurants').select(RESTAURANT_COLUMNS);
    
    if (currentRole === 'CUSTOMER' && sessionRestaurantSlug) {
      query = query.eq('slug', sessionRestaurantSlug).eq('is_online', true);
    } else if (currentRole === 'CUSTOMER' && sessionRestaurantId) {
      query = query.eq('id', sessionRestaurantId).eq('is_online', true);
    } else if (currentRole === 'CUSTOMER' && sessionLocation) {
      query = query.eq('location_name', sessionLocation).eq('is_online', true);
    } else if (currentRole !== 'ADMIN' && currentUser?.restaurantId) {
      // Staff-facing sessions only need their own company and menu.
      query = query.eq('id', currentUser.restaurantId);
    }

    const resResult = await withTimeout(query, 8000);
    if (!resResult) return;
    const { data: resData, error: resError } = resResult;
    if (resError || !resData) return;

    const restaurantIds = resData.map(r => r.id);
    let menuQuery = supabase.from('menu_items').select(MENU_ITEM_COLUMNS).in('restaurant_id', restaurantIds);

    if (currentRole === 'CUSTOMER') {
      menuQuery = menuQuery.eq('is_archived', false);
    }

    const menuResult = await withTimeout(menuQuery, 8000);
    if (!menuResult) return;
    const { data: menuData, error: menuError } = menuResult;

    if (!menuError && menuData) {
      const formatted: Restaurant[] = resData.map(res => ({
        id: res.id, 
        name: res.name, 
        logo: res.logo, 
        vendorId: res.vendor_id,
        location: res.location_name, 
        created_at: res.created_at,
        isOnline: res.is_online === true || res.is_online === null,
        slug: res.slug || '',
        kitchenDivisions: normalizeKitchenDepartments(res.kitchen_divisions),
        kitchenEnabled: res.kitchen_enabled === true,
        settings: (() => {
          const raw = res.settings ? (typeof res.settings === 'string' ? JSON.parse(res.settings) : res.settings) : null;
          const localSettings = localStorage.getItem(`qs_settings_${res.id}`);
          // DB is authoritative (cross-device); localStorage is only a fallback when DB has nothing.
          // Expand compressed delta → full settings so all consumers get a complete object.
          const base = raw || (localSettings ? JSON.parse(localSettings) : null);
          return base ? expandPosSettings(base, res.name) : undefined;
        })(),
        categories: res.categories || [],
        modifiers: res.modifiers || [],
        addOnItems: res.add_on_items || [],
        menu: menuData.filter(m => m.restaurant_id === res.id).map(m => {
          const temp = m.temp_options || {};
          const others = m.other_variants || {};
          const addOns = m.add_ons || [];
          
          return {
            id: m.id, name: m.name, description: m.description, price: Number(m.price),
            image: m.image, category: m.category, isArchived: m.is_archived,
            sizes: m.sizes,
            tempOptions: {
              enabled: temp.enabled ?? false,
              hot: temp.hot ?? 0,
              cold: temp.cold ?? 0,
              options: Array.isArray(temp.options) ? temp.options : (temp.enabled ? [
                ...(temp.hot !== undefined ? [{ name: 'Hot', price: temp.hot ?? 0 }] : []),
                ...(temp.cold !== undefined ? [{ name: 'Cold', price: temp.cold ?? 0 }] : []),
              ] : []),
            },
            variantOptions: others.variantOptions ? {
              enabled: others.variantOptions.enabled ?? false,
              options: Array.isArray(others.variantOptions.options) ? others.variantOptions.options : [],
            } : { enabled: false, options: [] },
            otherVariantName: others.name || '',
            otherVariants: others.options || [],
            otherVariantsEnabled: others.enabled ?? false,
            linkedModifiers: others.linkedModifiers || (others.enabled && others.name ? [others.name] : []),
            addOns: addOns,
            cost: others.cost ?? 0,
            autoCostFromProduction: others.autoCostFromProduction ?? false,
            sku: others.sku ?? '',
            barcode: others.barcode ?? '',
            soldBy: others.soldBy ?? 'each',
            trackStock: others.trackStock ?? false,
            color: others.color ?? undefined,
            onlineDisabled: others.onlineDisabled ?? false,
            onlinePrice: others.onlinePrice ?? undefined,
            mixAndMatch: others.mixAndMatch ? {
              enabled: others.mixAndMatch.enabled ?? false,
              selections: Array.isArray(others.mixAndMatch.selections) ? others.mixAndMatch.selections : [],
            } : { enabled: false, selections: [] },
            promotionDiscount: normalizeMenuPromotionDiscount(others.promotionDiscount),
          };
        })
      }));
      setRestaurants(formatted);
      persistCache(cacheKey('qs_cache_restaurants'), formatted);
      if (currentUser?.restaurantId && formatted.some(restaurant => restaurant.id === currentUser.restaurantId)) {
        setHydratedRestaurantSettingsId(currentUser.restaurantId);
      }
    }
  }, [currentRole, currentUser?.restaurantId, sessionLocation, sessionRestaurantId, sessionRestaurantSlug]);

  const fetchSubscriptions = useCallback(async () => {
    if (currentRole !== 'ADMIN' && !currentUser?.restaurantId) return;
    let query = supabase.from('subscriptions').select(SUBSCRIPTION_COLUMNS);
    if (currentRole !== 'ADMIN' && currentUser?.restaurantId) {
      query = query.eq('restaurant_id', currentUser.restaurantId);
    }

    const result = await withTimeout(query, 6000);
    if (!result) return;
    const { data, error } = result;
    if (!error && data) {
      setVendorSubscriptions(prev => {
        const map: Record<string, Subscription> = currentRole !== 'ADMIN' && currentUser?.restaurantId ? { ...prev } : {};
        if (currentUser?.restaurantId && !data.length) delete map[currentUser.restaurantId];
        data.forEach((s: any) => { map[s.restaurant_id] = s; });
        return map;
      });
    }
  }, [currentRole, currentUser?.restaurantId]);

  // Realtime remains the primary update path. Every four hours, compare only the
  // server's update marker and fetch the full row if it actually changed. The
  // cached expiry continues to drive the local expiry timer while offline.
  useEffect(() => {
    const restaurantId = currentUser?.restaurantId;
    if (!restaurantId || currentRole === 'ADMIN' || currentRole === 'CUSTOMER') return;

    const checkForSubscriptionChange = async () => {
      if (!navigator.onLine) return;

      const result = await withTimeout(
        supabase
          .from('subscriptions')
          .select('restaurant_id, plan_id, status, current_period_end, trial_end, access_locked, access_lock_at, updated_at')
          .eq('restaurant_id', restaurantId)
          .maybeSingle(),
        6000
      );
      if (!result) return;

      const { data, error } = result;
      if (error) return;

      const cached = vendorSubscriptionsRef.current[restaurantId];
      if (!data) {
        if (cached) {
          setVendorSubscriptions(prev => {
            const next = { ...prev };
            delete next[restaurantId];
            return next;
          });
        }
        return;
      }

      const accessStateChanged = !cached
        || cached.updated_at !== data.updated_at
        || cached.plan_id !== data.plan_id
        || cached.status !== data.status
        || (cached.current_period_end ?? null) !== (data.current_period_end ?? null)
        || (cached.trial_end ?? null) !== (data.trial_end ?? null)
        || (cached.access_locked ?? false) !== (data.access_locked ?? false)
        || (cached.access_lock_at ?? null) !== (data.access_lock_at ?? null);

      if (accessStateChanged) {
        await fetchSubscriptions();
      }
    };

    const intervalId = window.setInterval(
      checkForSubscriptionChange,
      SUBSCRIPTION_CHANGE_CHECK_INTERVAL_MS
    );
    return () => window.clearInterval(intervalId);
  }, [currentRole, currentUser?.restaurantId, fetchSubscriptions]);

  useEffect(() => {
    const roleCanOwnRestaurant = currentRole === 'VENDOR' || currentRole === 'CASHIER' || currentRole === 'KITCHEN' || currentRole === 'ORDER_TAKER' || currentRole === 'HR';
    const restaurantId = currentUser?.restaurantId;

    if (!roleCanOwnRestaurant || !restaurantId) return;
    const reconciliationKey = `${currentRole}|${restaurantId}`;
    if (accessReconciliationKeyRef.current === reconciliationKey) return;
    accessReconciliationKeyRef.current = reconciliationKey;

    const reconcileAccess = async () => {
      try {
        const res = await fetch('/api/stripe/billing?action=reconcile-access', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ restaurantId }),
        });

        if (!res.ok) return;
        const data = await res.json();
        if (data?.updated) {
          await Promise.all([fetchRestaurants(), fetchSubscriptions()]);
        }
      } catch {
        // Silent: this is a best-effort sync.
      }
    };

    reconcileAccess();
  }, [currentRole, currentUser?.restaurantId, fetchRestaurants, fetchSubscriptions]);

  const fetchOrders = useCallback(async () => {
    // Admin reporting is server-paginated/aggregated and must never prime the
    // session by downloading a cross-restaurant order cache.
    if (isFetchingRef.current || !currentRole || currentRole === 'ADMIN') return;
    isFetchingRef.current = true;
    try {
      let query = supabase.from('orders').select(ORDER_COLUMNS).order('timestamp', { ascending: false }).limit(200);
      
      if (currentRole === 'CUSTOMER') {
        if (sessionLocation && sessionTable) {
          query = query.eq('location_name', sessionLocation).eq('table_number', sessionTable).limit(10);
        } else if (sessionRestaurantId && sessionTable) {
          query = query.eq('restaurant_id', sessionRestaurantId).eq('table_number', sessionTable).limit(10);
        } else {
          isFetchingRef.current = false;
          return;
        }
      } else if (currentUser?.restaurantId) {
        // Every staff role is scoped to its own restaurant.
        query = query.eq('restaurant_id', currentUser.restaurantId);
      }

      const queryResult = await withTimeout(query, 6000);
      if (!queryResult) { isFetchingRef.current = false; return; }
      const { data, error } = queryResult;
      if (!error && data) {
        setOrders(prev => {
          const mapped = data.map(o => {
            const mappedOrder: Order = {
              id: o.id, 
              items: Array.isArray(o.items) ? o.items : (typeof o.items === 'string' ? JSON.parse(o.items) : []), 
              total: Number(o.total || 0),
              status: o.status as OrderStatus, 
              timestamp: parseTimestamp(o.timestamp),
              customerId: o.customer_id, 
              restaurantId: o.restaurant_id,
              tableNumber: o.table_number, 
              diningType: o.dining_type || undefined,
              locationName: o.location_name,
              remark: o.remark, 
              rejectionReason: o.rejection_reason, 
              rejectionNote: o.rejection_note,
              paymentMethod: o.payment_method,
              cashierName: o.cashier_name,
              amountReceived: o.amount_received != null ? Number(o.amount_received) : undefined,
              changeAmount: o.change_amount != null ? Number(o.change_amount) : undefined,
              orderSource: o.order_source || undefined,
              eReceiptId: o.e_receipt_id || undefined,
              updatedAt: o.updated_at || undefined,
            };
            const localOrder = prev.find(p => p.id === o.id);
            if (localOrder) {
              // If locked, keep local status entirely
              if (lockedOrderIds.current.has(o.id)) {
                mappedOrder.status = localOrder.status;
                mappedOrder.paymentMethod = localOrder.paymentMethod;
                mappedOrder.cashierName = localOrder.cashierName;
                mappedOrder.amountReceived = localOrder.amountReceived;
                mappedOrder.changeAmount = localOrder.changeAmount;
              } else {
                // Even without a lock, never regress status
                const localPriority = STATUS_PRIORITY[localOrder.status] ?? 0;
                const dbPriority = STATUS_PRIORITY[mappedOrder.status] ?? 0;
                if (dbPriority < localPriority) {
                  mappedOrder.status = localOrder.status;
                  mappedOrder.paymentMethod = localOrder.paymentMethod ?? mappedOrder.paymentMethod;
                  mappedOrder.cashierName = localOrder.cashierName ?? mappedOrder.cashierName;
                  mappedOrder.amountReceived = localOrder.amountReceived ?? mappedOrder.amountReceived;
                  mappedOrder.changeAmount = localOrder.changeAmount ?? mappedOrder.changeAmount;
                }
              }
            }
            return mappedOrder;
          });

          if (mapped.length > 0) {
            const maxTs = Math.max(...mapped.map(o => o.timestamp));
            if (maxTs > lastOrderTimestampRef.current) {
              lastOrderTimestampRef.current = maxTs;
            }
            mapped.forEach(order => rememberKnownOrderId(order.restaurantId, order.id));
          }

          persistCache(cacheKey('qs_cache_orders'), mapped);
          return mapped;
        });
      }
    } catch (e) {
      console.error("Fetch orders failed", e);
    } finally {
      isFetchingRef.current = false;
    }
  }, [currentRole, sessionLocation, sessionTable, currentUser, rememberKnownOrderId]);

  const fetchNewOrders = useCallback(async () => {
    if (isFetchingRef.current) return;
    const savedUser = localStorage.getItem(cacheKey('qs_user'));
    if (!savedUser) return;
    const user = JSON.parse(savedUser);
    if (!LIVE_ORDER_POLLING_ROLES.includes(user.role) || !user.restaurantId) return;

    isFetchingRef.current = true;
    try {
      const pollResult = await withTimeout(
        supabase.from('orders')
          .select(ORDER_COLUMNS)
          .eq('restaurant_id', user.restaurantId)
          .gt('timestamp', lastOrderTimestampRef.current)
          .order('timestamp', { ascending: false }),
        5000
      );
      if (!pollResult) return;
      const { data, error } = pollResult;

      if (!error && data && data.length > 0) {
        const newMapped = data.map(o => ({
          id: o.id,
          items: Array.isArray(o.items) ? o.items : (typeof o.items === 'string' ? JSON.parse(o.items) : []),
          total: Number(o.total || 0),
          status: o.status as OrderStatus,
          timestamp: parseTimestamp(o.timestamp),
          customerId: o.customer_id,
          restaurantId: o.restaurant_id,
          tableNumber: o.table_number,
          diningType: o.dining_type || undefined,
          locationName: o.location_name,
          remark: o.remark,
          rejectionReason: o.rejection_reason,
          rejectionNote: o.rejection_note,
          paymentMethod: o.payment_method,
          cashierName: o.cashier_name,
          amountReceived: o.amount_received != null ? Number(o.amount_received) : undefined,
          changeAmount: o.change_amount != null ? Number(o.change_amount) : undefined,
          orderSource: o.order_source || undefined,
          eReceiptId: o.e_receipt_id || undefined
        }));

        setOrders(prev => {
          const filteredNew = newMapped.filter(n => !prev.some(p => p.id === n.id));
          if (filteredNew.length === 0) return prev;
          const updated = [...filteredNew, ...prev].slice(0, 200);
          persistCache(cacheKey('qs_cache_orders'), updated);
          filteredNew.forEach(order => rememberKnownOrderId(order.restaurantId, order.id));
          
          const maxTs = Math.max(...updated.map(o => o.timestamp));
          if (maxTs > lastOrderTimestampRef.current) {
            lastOrderTimestampRef.current = maxTs;
          }
          
          return updated;
        });
        setLastSyncTime(new Date());
      }
      
      // Refresh recent orders so missed realtime status changes are recovered.
      try {
        const lastSync = lastSyncTimeRef.current;
        if (lastSync) {
          const updatesResult = await withTimeout(
            supabase.from('orders')
              .select(ORDER_COLUMNS)
              .eq('restaurant_id', user.restaurantId)
              .gte('timestamp', Date.now() - (24 * 60 * 60 * 1000))
              .order('timestamp', { ascending: false })
              .limit(200),
            5000
          );

          if (updatesResult && updatesResult.data && updatesResult.data.length > 0) {
            const updatedMapped = updatesResult.data.map((o: any) => ({
              id: o.id,
              items: Array.isArray(o.items) ? o.items : (typeof o.items === 'string' ? JSON.parse(o.items) : []),
              total: Number(o.total || 0),
              status: o.status as OrderStatus,
              timestamp: parseTimestamp(o.timestamp),
              customerId: o.customer_id,
              restaurantId: o.restaurant_id,
              tableNumber: o.table_number,
              diningType: o.dining_type || undefined,
              locationName: o.location_name,
              remark: o.remark,
              rejectionReason: o.rejection_reason,
              rejectionNote: o.rejection_note,
              paymentMethod: o.payment_method,
              cashierName: o.cashier_name,
              amountReceived: o.amount_received != null ? Number(o.amount_received) : undefined,
              changeAmount: o.change_amount != null ? Number(o.change_amount) : undefined,
              orderSource: o.order_source || undefined,
              eReceiptId: o.e_receipt_id || undefined
            }));

            setOrders(prev => {
              const map = new Map(prev.map(p => [p.id, p]));
              updatedMapped.forEach((u: Order) => {
                const existing = map.get(u.id);
                if (!existing) {
                  map.set(u.id, u);
                } else {
                  // Respect locked ids and status priority
                  if (lockedOrderIds.current.has(u.id)) return;
                  const existingPriority = STATUS_PRIORITY[existing.status] ?? 0;
                  const incomingPriority = STATUS_PRIORITY[u.status] ?? 0;
                  if (incomingPriority < existingPriority) return;
                  map.set(u.id, { ...existing, ...u });
                }
              });
              const merged = Array.from(map.values()).sort((a, b) => b.timestamp - a.timestamp).slice(0, 200);
              persistCache(cacheKey('qs_cache_orders'), merged);
              return merged;
            });
            setLastSyncTime(new Date());
          }
        }
      } catch (err) {
        // Non-fatal — continue
        console.warn('Update poll failed', err);
      }
    } catch (e) {
      console.error("Fetch new orders failed", e);
    } finally {
      isFetchingRef.current = false;
    }
  }, [rememberKnownOrderId]);

  // Combined refresh function to ensure heartbeat works reliably
  const refreshAppData = useCallback(async () => {
    await Promise.allSettled([fetchOrders(), fetchRestaurants(), fetchSubscriptions()]);
    setLastSyncTime(new Date());
  }, [fetchOrders, fetchRestaurants, fetchSubscriptions]);

  // QR Redirection Logic
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const loc = params.get('loc');
    const restaurantId = params.get('restaurant');
    const restaurantSlug = params.get('r');
    const table = params.get('table');
    if (restaurantSlug && !table) {
      // Online shop — no table needed, show the public shop page
      setOnlineShopSlug(restaurantSlug);
      setView('ONLINE_SHOP');
      if (!params.has('shop_bill')) window.history.replaceState({}, '', window.location.pathname);
      return;
    }
    if (restaurantSlug && table) {
      // Short slug QR — e.g. ?r=burger-palace&table=1
      setSessionRestaurantSlug(restaurantSlug);
      setSessionRestaurantId(null);
      setSessionTable(table);
      setSessionLocation(null);
      setCart([]);
      setCurrentRole('CUSTOMER');
      setView('APP');
      localStorage.setItem('qs_role', 'CUSTOMER');
      localStorage.setItem(cacheKey('qs_view'), 'APP');
      localStorage.setItem('qs_session_restaurant_slug', restaurantSlug);
      localStorage.setItem('qs_session_table', table);
      localStorage.removeItem('qs_session_restaurant_id');
      localStorage.removeItem('qs_session_location');
      window.history.replaceState({}, '', window.location.pathname);
    } else if (restaurantId && table) {
      // Legacy full UUID QR
      setSessionRestaurantId(restaurantId);
      setSessionRestaurantSlug(null);
      setSessionTable(table);
      setSessionLocation(null);
      setCart([]);
      setCurrentRole('CUSTOMER');
      setView('APP');
      localStorage.setItem('qs_role', 'CUSTOMER');
      localStorage.setItem(cacheKey('qs_view'), 'APP');
      localStorage.setItem('qs_session_restaurant_id', restaurantId);
      localStorage.setItem('qs_session_table', table);
      localStorage.removeItem('qs_session_restaurant_slug');
      localStorage.removeItem('qs_session_location');
      window.history.replaceState({}, '', window.location.pathname);
    } else if (loc && table) {
      setSessionLocation(loc);
      setSessionTable(table);
      setSessionRestaurantId(null);
      setSessionRestaurantSlug(null);
      setCart([]);
      setCurrentRole('CUSTOMER');
      setView('APP');
      localStorage.setItem('qs_role', 'CUSTOMER');
      localStorage.setItem(cacheKey('qs_view'), 'APP');
      localStorage.setItem('qs_session_location', loc);
      localStorage.setItem('qs_session_table', table);
      localStorage.removeItem('qs_session_restaurant_id');
      localStorage.removeItem('qs_session_restaurant_slug');
      window.history.replaceState({}, '', window.location.pathname);
    }
  }, []);

  // Resolve slug → restaurant ID once restaurants are fetched
  useEffect(() => {
    if (sessionRestaurantSlug && !sessionRestaurantId && restaurants.length > 0) {
      const match = restaurants.find(r => r.slug === sessionRestaurantSlug);
      if (match) {
        setSessionRestaurantId(match.id);
        localStorage.setItem('qs_session_restaurant_id', match.id);
      }
    }
  }, [restaurants, sessionRestaurantSlug, sessionRestaurantId]);

  // Compute active vendor and current area early for hooks
  const activeVendorRes = (currentUser?.role === 'VENDOR' || currentUser?.role === 'KITCHEN' || currentUser?.role === 'ORDER_TAKER' || currentUser?.role === 'HR') ? restaurants.find(r => r.id === currentUser.restaurantId) : null;
  const currentArea = locations.find(l => l.name === sessionLocation);
  const backOfficeLiveOrders = useMemo(() => {
    const restaurantId = currentUser?.restaurantId;
    return restaurantId ? orders.filter(order => order.restaurantId === restaurantId) : [];
  }, [orders, currentUser?.restaurantId]);
  const [hasOpenedBackOffice, setHasOpenedBackOffice] = useState(() => view === 'BACK_OFFICE');
  const [salesReportDownloader, setSalesReportDownloader] = useState<((options: ReportDownloadOptions) => Promise<void>) | null>(null);
  const registerSalesReportDownloader = useCallback((handler: ((options: ReportDownloadOptions) => Promise<void>) | null) => {
    setSalesReportDownloader(() => handler);
  }, []);

  useEffect(() => {
    if (!currentUser) {
      setHasOpenedBackOffice(false);
    } else if (view === 'BACK_OFFICE') {
      setHasOpenedBackOffice(true);
    }
  }, [currentUser, view]);

  useEffect(() => {
    lastSyncTimeRef.current = lastSyncTime;
  }, [lastSyncTime]);

  // Global Data Initialization
  useEffect(() => {
    const initializationKey = [
      currentRole || 'anonymous',
      currentUser?.restaurantId || '',
      sessionRestaurantId || '',
      sessionRestaurantSlug || '',
      sessionLocation || '',
      sessionTable || '',
    ].join('|');

    // React Strict Mode intentionally re-runs mount effects in development.
    // Do not turn that safety check into a second set of network requests.
    if (appInitializationKeyRef.current === initializationKey) return;
    appInitializationKeyRef.current = initializationKey;

    const initApp = async () => {
      const isVendorBackOffice = viewRef.current === 'BACK_OFFICE'
        && (currentRole === 'VENDOR' || currentRole === 'HR');

      if (isVendorBackOffice) {
        // Dashboard orders come from the report API. The POS order cache,
        // locations and sequence tracker are not needed to open Back Office.
        await Promise.allSettled([fetchRestaurants(), fetchSubscriptions()]);
      } else {
        await Promise.allSettled([fetchUsers(), fetchLocations(), fetchRestaurants(), fetchOrders(), fetchSubscriptions()]);
      }
      setLastSyncTime(new Date());
      setIsLoading(false);
    };
    initApp();
  }, [fetchUsers, fetchLocations, fetchRestaurants, fetchOrders, fetchSubscriptions]);
  
    // Initialize tracker when user logs in (for CASHIER/VENDOR roles)
    useEffect(() => {
      if (view !== 'BACK_OFFICE' && (currentRole === 'CASHIER' || currentRole === 'VENDOR' || currentRole === 'KITCHEN')) {
        const trackerKey = `${currentRole}|${currentUser?.restaurantId || ''}`;
        if (orderTrackerInitializationKeyRef.current === trackerKey) return;
        orderTrackerInitializationKeyRef.current = trackerKey;
        console.log(`[TRACKER] User logged in/switched role to ${currentRole}, initializing tracker`);
        initializeOrderNumberTracker();
      } else if (!currentUser?.restaurantId) {
        orderTrackerInitializationKeyRef.current = '';
      }
    }, [currentUser?.restaurantId, currentRole, view]);

  // Real-time Subscriptions
  useEffect(() => {
    // Determine filter based on role
    let orderFilter = undefined;
    if (currentRole === 'CUSTOMER' && sessionLocation) {
      orderFilter = `location_name=eq.${sessionLocation}`;
    } else if (currentRole === 'CUSTOMER' && sessionRestaurantId) {
      orderFilter = `restaurant_id=eq.${sessionRestaurantId}`;
    } else if (currentRole !== 'ADMIN' && currentUser?.restaurantId) {
      orderFilter = `restaurant_id=eq.${currentUser.restaurantId}`;
    }
    const subscriptionFilter = currentRole !== 'ADMIN' && currentUser?.restaurantId
      ? `restaurant_id=eq.${currentUser.restaurantId}`
      : undefined;

    const channel = supabase.channel('qs-realtime-optimized');
    // Admin dashboards refresh compact aggregates; subscribing an admin to
    // every order event would recreate the same cross-platform data flood.
    if (currentRole !== 'ADMIN' && currentRole !== 'KITCHEN') {
      const insertFilter: any = { event: 'INSERT', schema: 'public', table: 'orders' };
      if (orderFilter) insertFilter.filter = orderFilter;
      channel.on('postgres_changes', insertFilter, (payload) => {
        const o = payload.new as any;
        const mappedOrder: Order = {
          id: o.id, 
          items: Array.isArray(o.items) ? o.items : (typeof o.items === 'string' ? JSON.parse(o.items) : []), 
          total: Number(o.total || 0),
          status: o.status as OrderStatus, 
          timestamp: parseTimestamp(o.timestamp),
          customerId: o.customer_id, 
          restaurantId: o.restaurant_id,
          tableNumber: o.table_number, 
          diningType: o.dining_type || undefined,
          locationName: o.location_name,
          remark: o.remark, 
          rejectionReason: o.rejection_reason, 
          rejectionNote: o.rejection_note,
          paymentMethod: o.payment_method,
          cashierName: o.cashier_name,
          amountReceived: o.amount_received != null ? Number(o.amount_received) : undefined,
          changeAmount: o.change_amount != null ? Number(o.change_amount) : undefined,
          orderSource: o.order_source || undefined,
          eReceiptId: o.e_receipt_id || undefined
        };
        
        setOrders(prev => {
          if (prev.some(existing => existing.id === mappedOrder.id)) return prev;
          const updated = [mappedOrder, ...prev].slice(0, 200);
          persistCache(cacheKey('qs_cache_orders'), updated);
          rememberKnownOrderId(mappedOrder.restaurantId, mappedOrder.id);
          if (mappedOrder.timestamp > lastOrderTimestampRef.current) {
            lastOrderTimestampRef.current = mappedOrder.timestamp;
          }
          return updated;
        });
        setLastSyncTime(new Date());
      })
      ;
      const updateFilter: any = { event: 'UPDATE', schema: 'public', table: 'orders' };
      if (orderFilter) updateFilter.filter = orderFilter;
      channel.on('postgres_changes', updateFilter, (payload) => {
      console.debug('[realtime] ORDER UPDATE payload', payload);
      const o = payload.new as any;
        setOrders(prev => {
          let found = false;
          const updated = prev.map(existing => {
            if (existing.id === o.id) {
              found = true;
              const incomingStatus = o.status as OrderStatus;
              const existingPriority = STATUS_PRIORITY[existing.status] ?? 0;
              const incomingPriority = STATUS_PRIORITY[incomingStatus] ?? 0;

              // If locked, only accept updates that match or advance the status
              if (lockedOrderIds.current.has(o.id)) {
                if (incomingPriority >= existingPriority) {
                  // Confirmed or advanced by another screen — clear lock and accept update
                  lockedOrderIds.current.delete(o.id);
                } else {
                  // Still locked and the incoming event is older — keep local state
                  return existing;
                }
              }

              // Prevent stale realtime events from regressing order status
              if (incomingPriority < existingPriority) {
                return existing; // Never go backwards
              }

              return {
                ...existing,
                items: Array.isArray(o.items) ? o.items : (typeof o.items === 'string' ? JSON.parse(o.items) : existing.items),
                total: o.total != null ? Number(o.total) : existing.total,
                status: incomingStatus,
                remark: o.remark ?? existing.remark,
                rejectionReason: o.rejection_reason,
                rejectionNote: o.rejection_note,
                diningType: o.dining_type ?? existing.diningType,
                paymentMethod: o.payment_method ?? existing.paymentMethod,
                cashierName: o.cashier_name ?? existing.cashierName,
                amountReceived: o.amount_received != null ? Number(o.amount_received) : existing.amountReceived,
                changeAmount: o.change_amount != null ? Number(o.change_amount) : existing.changeAmount,
                orderSource: o.order_source ?? existing.orderSource,
                eReceiptId: o.e_receipt_id ?? existing.eReceiptId,
                updatedAt: o.updated_at ?? existing.updatedAt,
              };
            }
            return existing;
          });

          if (!found) {
            // If we don't have this order locally yet, insert it so status changes are visible
            const mappedOrder: Order = {
              id: o.id,
              items: Array.isArray(o.items) ? o.items : (typeof o.items === 'string' ? JSON.parse(o.items) : []),
              total: Number(o.total || 0),
              status: o.status as OrderStatus,
              timestamp: parseTimestamp(o.timestamp),
              customerId: o.customer_id,
              restaurantId: o.restaurant_id,
              tableNumber: o.table_number,
              diningType: o.dining_type || undefined,
              locationName: o.location_name,
              remark: o.remark,
              rejectionReason: o.rejection_reason,
              rejectionNote: o.rejection_note,
              paymentMethod: o.payment_method,
              cashierName: o.cashier_name,
              amountReceived: o.amount_received != null ? Number(o.amount_received) : undefined,
              changeAmount: o.change_amount != null ? Number(o.change_amount) : undefined,
              orderSource: o.order_source || undefined,
              eReceiptId: o.e_receipt_id || undefined,
              updatedAt: o.updated_at || undefined,
            };
            const prepended = [mappedOrder, ...updated].slice(0, 200);
            rememberKnownOrderId(mappedOrder.restaurantId, mappedOrder.id);
            if (mappedOrder.timestamp > lastOrderTimestampRef.current) lastOrderTimestampRef.current = mappedOrder.timestamp;
            persistCache(cacheKey('qs_cache_orders'), prepended);
            return prepended;
          }

          persistCache(cacheKey('qs_cache_orders'), updated);
          return updated;
        });
        setLastSyncTime(new Date());
      });
    }

    const restaurantFilter = currentRole === 'CUSTOMER' && sessionLocation
      ? `location_name=eq.${sessionLocation}`
      : currentRole === 'CUSTOMER' && sessionRestaurantId
        ? `id=eq.${sessionRestaurantId}`
        : currentRole !== 'ADMIN' && currentUser?.restaurantId
          ? `id=eq.${currentUser.restaurantId}`
          : undefined;

    channel.on('postgres_changes', {
        event: 'UPDATE', 
        schema: 'public', 
        table: 'restaurants',
        ...(restaurantFilter ? { filter: restaurantFilter } : {}),
      }, (payload) => {
        const res = payload.new;
        const newSettings = res.settings ? (typeof res.settings === 'string' ? JSON.parse(res.settings) : res.settings) : undefined;
        setRestaurants(prev => {
          const currentRestaurant = prev.find(r => r.id === res.id);
          const expandedSettings = newSettings !== undefined
            ? expandPosSettings(newSettings, res.name || currentRestaurant?.name || '')
            : undefined;
          const updated = prev.map(r => r.id === res.id ? {
            ...r,
            isOnline: res.is_online === true || res.is_online === null,
            ...(expandedSettings !== undefined ? { settings: expandedSettings } : {}),
            kitchenEnabled: res.kitchen_enabled === true,
            kitchenDivisions: normalizeKitchenDepartments(res.kitchen_divisions),
          } : r);
          persistCache(cacheKey('qs_cache_restaurants'), updated);
          return updated;
        });
        setLastSyncTime(new Date());
      })
      .on('postgres_changes', {
        event: '*',
        schema: 'public',
        table: 'subscriptions',
        ...(subscriptionFilter ? { filter: subscriptionFilter } : {}),
      }, (payload) => {
        const row = payload.new as any;
        const oldRow = payload.old as any;
        setVendorSubscriptions(prev => {
          const next = { ...prev };
          if (payload.eventType === 'DELETE' && oldRow?.restaurant_id) {
            delete next[oldRow.restaurant_id];
          } else if (row?.restaurant_id) {
            next[row.restaurant_id] = row as Subscription;
          }
          return next;
        });
        setLastSyncTime(new Date());
      })
      .subscribe();

    return () => { 
      supabase.removeChannel(channel); 
    };
  }, [currentRole, sessionLocation, sessionRestaurantId, currentUser?.restaurantId, rememberKnownOrderId]);

  // Dedicated kitchen order channel. Every order source writes to the same
  // restaurant-scoped stream, so POS, QR, tableside, and future sources do not
  // need separate KDS integrations.
  useEffect(() => {
    const restaurantId = currentUser?.restaurantId;
    if (currentRole !== 'KITCHEN' || view !== 'APP' || !restaurantId) return;

    let active = true;
    const mapKitchenOrder = (row: any): Order => ({
      id: row.id,
      items: Array.isArray(row.items) ? row.items : (typeof row.items === 'string' ? JSON.parse(row.items) : []),
      total: Number(row.total || 0),
      status: row.status as OrderStatus,
      timestamp: parseTimestamp(row.timestamp),
      customerId: row.customer_id,
      restaurantId: row.restaurant_id,
      tableNumber: row.table_number,
      diningType: row.dining_type || undefined,
      locationName: row.location_name,
      remark: row.remark,
      rejectionReason: row.rejection_reason,
      rejectionNote: row.rejection_note,
      paymentMethod: row.payment_method,
      cashierName: row.cashier_name,
      amountReceived: row.amount_received != null ? Number(row.amount_received) : undefined,
      changeAmount: row.change_amount != null ? Number(row.change_amount) : undefined,
      orderSource: row.order_source || undefined,
      eReceiptId: row.e_receipt_id || undefined,
      updatedAt: row.updated_at || undefined,
    });

    const mergeKitchenOrders = (incomingOrders: Order[]) => {
      if (!active || incomingOrders.length === 0) return;
      setOrders(previous => {
        const byId = new Map(previous.map(order => [order.id, order]));
        incomingOrders.forEach(order => {
          const existing = byId.get(order.id);
          byId.set(order.id, existing ? { ...existing, ...order } : order);
          rememberKnownOrderId(order.restaurantId, order.id);
          if (order.timestamp > lastOrderTimestampRef.current) lastOrderTimestampRef.current = order.timestamp;
        });
        const merged = Array.from(byId.values())
          .sort((a, b) => b.timestamp - a.timestamp)
          .slice(0, 200);
        persistCache(cacheKey('qs_cache_orders'), merged);
        return merged;
      });
      setLastSyncTime(new Date());
    };

    const receiveKitchenOrder = (payload: { new: Record<string, unknown> }) => {
      const order = mapKitchenOrder(payload.new);
      if (order.restaurantId === restaurantId) mergeKitchenOrders([order]);
    };

    const catchUpKitchenOrders = async () => {
      const catchUpSince = Date.now() - (24 * 60 * 60 * 1000);
      const result = await withTimeout(
        supabase
          .from('orders')
          .select(ORDER_COLUMNS)
          .eq('restaurant_id', restaurantId)
          .or(`timestamp.gte.${catchUpSince},updated_at.gte.${new Date(catchUpSince).toISOString()}`)
          .order('updated_at', { ascending: false })
          .limit(200),
        7000,
      );
      if (!active || !result) return;
      if (result.error) {
        console.warn('[KDS] Initial order catch-up failed:', result.error);
        return;
      }
      mergeKitchenOrders((result.data || []).map(mapKitchenOrder));
    };

    const orderFilter = `restaurant_id=eq.${restaurantId}`;
    const kitchenOrdersChannel = supabase
      .channel(`qs-kitchen-orders-${restaurantId}`)
      .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'orders', filter: orderFilter }, receiveKitchenOrder)
      .on('postgres_changes', { event: 'UPDATE', schema: 'public', table: 'orders', filter: orderFilter }, receiveKitchenOrder)
      .subscribe(status => {
        if (status === 'SUBSCRIBED') void catchUpKitchenOrders();
        if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT') {
          console.warn(`[KDS] Kitchen order channel ${status.toLowerCase()}`);
        }
      });

    return () => {
      active = false;
      void supabase.removeChannel(kitchenOrdersChannel);
    };
  }, [currentRole, currentUser?.restaurantId, view, rememberKnownOrderId]);

  // Live-order fallback for installed QR, tableside, online shop, or kitchen
  // features. Standard POS sessions rely on local writes and do not poll.
  useEffect(() => {
    let interval: ReturnType<typeof setInterval> | undefined;
    const restaurant = restaurants.find(item => item.id === currentUser?.restaurantId);
    const shouldPoll = view === 'APP'
      && !!currentRole
      && LIVE_ORDER_POLLING_ROLES.includes(currentRole)
      && hydratedRestaurantSettingsId === currentUser?.restaurantId
      && (currentRole === 'KITCHEN' || hasInstalledLiveOrderFeature(restaurant));
    
    if (shouldPoll) {
      const pollIfVisible = () => {
        if (document.visibilityState === 'visible') fetchNewOrders();
      };
      pollIfVisible();
      interval = setInterval(pollIfVisible, LIVE_ORDER_POLL_INTERVAL_MS);
    }
    return () => {
      if (interval !== undefined) clearInterval(interval);
    };
  }, [currentRole, currentUser?.restaurantId, hydratedRestaurantSettingsId, restaurants, view, fetchNewOrders]);

  useEffect(() => {
    if (isDarkMode) document.documentElement.classList.add('dark');
    else document.documentElement.classList.remove('dark');
    localStorage.setItem('theme', isDarkMode ? 'dark' : 'light');
  }, [isDarkMode]);

  // Fetch announcements for restaurant staff with an in-app mail tool.
  useEffect(() => {
    if (currentUser?.restaurantId && (currentRole === 'VENDOR' || currentRole === 'CASHIER' || currentRole === 'KITCHEN')) {
      fetchAnnouncements(currentUser.restaurantId);
    }
  }, [currentUser?.restaurantId, currentRole, fetchAnnouncements]);

  useEffect(() => {
    if (!currentUser?.restaurantId || (currentRole !== 'VENDOR' && currentRole !== 'CASHIER' && currentRole !== 'KITCHEN')) return;
    const interval = window.setInterval(() => {
      if (document.visibilityState === 'visible') fetchAnnouncements(currentUser.restaurantId);
    }, 60000);
    return () => window.clearInterval(interval);
  }, [currentUser?.restaurantId, currentRole, fetchAnnouncements]);

  // Keep an active kitchen session's department assignment authoritative. A
  // manager's staff edit takes effect on the other device without stale login
  // data surviving in localStorage.
  useEffect(() => {
    if (currentUser?.role !== 'KITCHEN' || !currentUser.id) return;
    const userId = currentUser.id;
    const applyKitchenUser = (row: any) => {
      if (!row || row.id !== userId) return;
      setCurrentUser(previous => {
        if (!previous || previous.id !== userId) return previous;
        const updated: User = {
          ...previous,
          username: row.username ?? previous.username,
          isActive: row.is_active ?? previous.isActive,
          kitchenCategories: Array.isArray(row.kitchen_categories) ? row.kitchen_categories : undefined,
        };
        localStorage.setItem(cacheKey('qs_user'), JSON.stringify(updated));
        return updated;
      });
    };

    const refreshKitchenUser = async () => {
      const { data } = await supabase
        .from('users')
        .select('id,username,is_active,kitchen_categories')
        .eq('id', userId)
        .maybeSingle();
      applyKitchenUser(data);
    };
    void refreshKitchenUser();

    const channel = supabase
      .channel(`qs-kitchen-user-${userId}`)
      .on('postgres_changes', { event: 'UPDATE', schema: 'public', table: 'users', filter: `id=eq.${userId}` }, payload => {
        applyKitchenUser(payload.new);
      })
      .subscribe();
    return () => {
      void supabase.removeChannel(channel);
    };
  }, [currentUser?.id, currentUser?.role]);

  const handleScanSimulation = (locationName: string, tableNo: string) => {
    setSessionLocation(locationName);
    setSessionTable(tableNo);
    setCurrentRole('CUSTOMER');
    setView('APP');
    localStorage.setItem('qs_role', 'CUSTOMER');
    localStorage.setItem(cacheKey('qs_view'), 'APP');
    localStorage.setItem('qs_session_location', locationName);
    localStorage.setItem('qs_session_table', tableNo);
  };

  const placeOrder = async (remark: string) => {
    if (cart.length === 0) return;
    const uniqueRestaurantIdsInCart = Array.from(new Set(cart.map(item => item.restaurantId)));
    const offlineRestaurants = uniqueRestaurantIdsInCart
      .map(rid => restaurants.find(r => r.id === rid))
      .filter(res => !res || res.isOnline === false);

    if (offlineRestaurants.length > 0) {
      toast(`Error: The following kitchen(s) are currently offline: ${offlineRestaurants.map(r => r?.name).join(', ')}. Please remove these items from your cart.`, 'warning');
      return;
    }

    // Build orders per restaurant, each with its own unique order code
    const ordersToInsert: any[] = [];
    const orderIds: string[] = [];

    for (const rid of uniqueRestaurantIdsInCart) {
      const res = restaurants.find(r => r.id === rid);
      const routingRestaurant = await getFreshRestaurantForOrderRouting(rid, res);
      const code = resolveOrderCode(res, locations);

      // Query last order for THIS restaurant with its specific code prefix
      let nextNum = 1;
      const { data: recentOrders } = await supabase.from('orders')
        .select('id')
        .eq('restaurant_id', rid)
        .ilike('id', `${code}%`)
        .order('id', { ascending: false })
        .limit(50);

      if (recentOrders && recentOrders.length > 0) {
        for (const order of recentOrders) {
          const num = offlineQueue.extractOrderNumber(order.id, code);
          if (num > 0) {
            nextNum = num + 1;
            break;
          }
        }
      }

      const orderId = `${code}${String(nextNum).padStart(7, '0')}`;
      const itemsForThisRestaurant = withInitialKitchenItemStatuses(routingRestaurant, cart.filter(item => item.restaurantId === rid));
      const totalForThisRestaurant = itemsForThisRestaurant.reduce((acc, item) => acc + (item.price * item.quantity), 0);
      ordersToInsert.push({
        id: orderId, items: itemsForThisRestaurant, total: totalForThisRestaurant,
        status: getInitialKitchenOrderStatus(itemsForThisRestaurant), timestamp: Date.now(), customer_id: 'guest_user',
        restaurant_id: rid, table_number: sessionTable || 'N/A', location_name: sessionLocation || QS_DEFAULT_HUB,
        remark: remark,
        dining_type: 'Dine-in',
        order_source: 'qr_order'
      });
      orderIds.push(orderId);
    }

    let { error } = await supabase.from('orders').insert(ordersToInsert);
    if (error && (error.code === 'PGRST204' || /order_source|dining_type|e_receipt/i.test(error.message || ''))) {
      console.warn('Optional order columns missing – retrying QR batch without order_source/dining_type');
      const stripped = ordersToInsert.map(({ order_source, dining_type, ...rest }: any) => rest);
      ({ error } = await supabase.from('orders').insert(stripped));
    }
    if (error) toast("Placement Error: " + error.message, 'error');
    else {
      ordersToInsert.forEach(order => rememberKnownOrderId(order.restaurant_id, order.id));
      setCart([]);
      toast(`Your order(s) have been placed! Reference: ${orderIds.join(', ')}`, 'success');
    }
  };

  const handleLogin = async (user: User, portalMode: 'staff' | 'backoffice' = 'staff') => {
    const targetView = getLoginTargetView(user.role, portalMode);
    if (targetView === 'APP' && isBackOfficeOnlyRole(user.role)) {
      toast('Human Resources accounts can only access Back Office Portal.', 'error');
      return;
    }
    if (targetView === 'BACK_OFFICE' && !BACK_OFFICE_ROLES.includes(user.role)) {
      toast('This account is not allowed to access Back Office Portal.', 'error');
      return;
    }
    if (targetView === 'BACK_OFFICE' && !isBackOfficeOnlyRole(user.role) && isMobilePhoneDevice()) {
      toast(BACK_OFFICE_DEVICE_MESSAGE, 'warning');
      return;
    }

    establishUserSession(user, targetView);

    let loginSubscription: Subscription | null = user.restaurantId ? (vendorSubscriptions[user.restaurantId] || null) : null;
    if ((user.role === 'VENDOR' || user.role === 'CASHIER') && user.restaurantId) {
      try {
        const { data } = await supabase
          .from('subscriptions')
          .select('*')
          .eq('restaurant_id', user.restaurantId)
          .maybeSingle();
        if (data) {
          loginSubscription = data as Subscription;
          setVendorSubscriptions(prev => ({ ...prev, [user.restaurantId!]: data as Subscription }));
        }
      } catch {
        // Best effort only; cached subscription state still covers active sessions.
      }
    }

    const loginPlanLocked = isSubscriptionAccessLocked(loginSubscription);

    // Check shift-related prompts for VENDOR/CASHIER, but never interrupt a locked POS renewal flow.
    if ((user.role === 'VENDOR' || user.role === 'CASHIER') && user.restaurantId && !loginPlanLocked) {
      try {
        // Check if shift feature is enabled
        let shiftEnabled = false;
        try {
          const cached = localStorage.getItem(`qs_settings_${user.restaurantId}`);
          if (cached) {
            const parsed = JSON.parse(cached);
            if (parsed?.features?.shiftEnabled === true) shiftEnabled = true;
          }
        } catch { /* ignore */ }
        if (!shiftEnabled) {
          const r = restaurants.find(r => r.id === user.restaurantId);
          if (r?.settings?.features?.shiftEnabled === true) shiftEnabled = true;
        }

        if (shiftEnabled) {
          // First check if THIS user already has an open shift
          const { data: ownShifts } = await supabase
            .from('cashier_shifts')
            .select('*')
            .eq('restaurant_id', user.restaurantId)
            .eq('cashier_name', user.username)
            .eq('status', 'open')
            .order('opened_at', { ascending: false })
            .limit(1);

          if (ownShifts && ownShifts.length > 0) {
            // User's own shift is still active from a previous session
            setActiveShift(ownShifts[0] as CashierShift);
            setShowOwnShiftActive(true);
          } else {
            // Check if any OTHER user already has an open shift
            const { data: otherShifts } = await supabase
              .from('cashier_shifts')
              .select('cashier_name')
              .eq('restaurant_id', user.restaurantId)
              .eq('status', 'open')
              .neq('cashier_name', user.username)
              .limit(1);

            if (otherShifts && otherShifts.length > 0) {
              setShowOtherUserShiftAlert(otherShifts[0].cashier_name);
            } else {
              setShowLoginShiftPrompt(true);
            }
          }
        }
      } catch { /* ignore shift check errors */ }
    } else if (loginPlanLocked) {
      setShowOwnShiftActive(false);
      setShowOtherUserShiftAlert(null);
      setShowLoginShiftPrompt(false);
    }
  };

  const handleLogoutAttempt = () => {
    // If shift is active and shift feature is enabled, confirm first
    if (activeShift && isShiftFeatureEnabledForRestaurant(currentUser?.restaurantId)) {
      setShowLogoutConfirm(true);
      return;
    }
    handleLogout();
  };

  const handleLogout = () => {
    void fetch('/api/toyyibpay?action=logout', {method:'POST'}).catch(() => {});
    setShowLogoutConfirm(false);
    setActiveShift(null);
    setCurrentUser(null); 
    setCurrentRole(null); 
    setSessionLocation(null);
    setSessionTable(null);
    setSessionRestaurantId(null);
    setSessionRestaurantSlug(null);
    setView('MARKETING'); 
    localStorage.removeItem(cacheKey('qs_user'));
    localStorage.removeItem('qs_role');
    localStorage.removeItem(cacheKey('qs_view'));
    localStorage.removeItem('qs_session_location');
    localStorage.removeItem('qs_session_table');
    localStorage.removeItem('qs_session_restaurant_id');
    localStorage.removeItem('qs_session_restaurant_slug');
    localStorage.removeItem(cacheKey('qs_cache_users'));
    localStorage.removeItem(cacheKey('qs_cache_restaurants'));
    localStorage.removeItem(cacheKey('qs_cache_orders'));
    localStorage.removeItem(cacheKey('qs_cache_locations'));
  };

  const handleClearSession = () => {
    setSessionLocation(null);
    setSessionTable(null);
    setSessionRestaurantId(null);
    setSessionRestaurantSlug(null);
    localStorage.removeItem('qs_session_location');
    localStorage.removeItem('qs_session_table');
    localStorage.removeItem('qs_session_restaurant_id');
    localStorage.removeItem('qs_session_restaurant_slug');
    localStorage.removeItem('qs_role');
    localStorage.removeItem(cacheKey('qs_view'));
    setCurrentRole(null);
    setView('MARKETING');
  };

  // Block KITCHEN users at runtime if their saved KDS install status is disabled.
  useEffect(() => {
    if (currentUser?.role === 'KITCHEN' && activeVendorRes && !isKitchenEnabledForRouting(activeVendorRes)) {
      toast('Kitchen Display System has been disabled. You have been logged out.', 'warning');
      handleLogout();
    }
  }, [currentUser?.role, activeVendorRes?.kitchenEnabled]);

  // Block ORDER_TAKER users at runtime if tableside ordering is disabled
  useEffect(() => {
    if (currentUser?.role === 'ORDER_TAKER' && activeVendorRes && !activeVendorRes.settings?.features?.tablesideOrderingEnabled) {
      toast('Tableside Ordering has been disabled. You have been logged out.', 'warning');
      handleLogout();
    }
  }, [currentUser?.role, activeVendorRes?.settings?.features?.tablesideOrderingEnabled]);

  // Adapter for POS views — matches their onUpdateOrder prop signature
  type StockItemRecord = {
    menuItemId: string;
    name: string;
    category: string;
    currentStock: number;
    lowStockThreshold: number;
    unit: string;
    lastRestocked?: number;
    stockEnabled: boolean;
  };

  type ProductionRecord = {
    id: string;
    producedItemId: string;
    producedItemName: string;
    quantityProduced: number;
    appliesTo?: 'all' | 'variants';
    variantKey?: string;
    variantLabel?: string;
    ingredients: {
      menuItemId: string;
      name: string;
      quantityUsed: number;
      unit: string;
      stockQuantityUsed?: number;
      stockUnit?: string;
    }[];
    timestamp: number;
  };

  type InventoryHistoryEntry = {
    id: string;
    action: string;
    itemName: string;
    quantity: number;
    unit?: string;
    detail?: string;
    type: 'in' | 'out' | 'adjust';
    timestamp: number;
    reference: string;
  };

  const getIngredientStockUnit = (item?: Partial<IngredientItem>) => item?.unit || 'pcs';
  const getCartItemProductionVariantKey = (item: CartItem) => {
    if (item.selectedSize) return `size:${item.selectedSize}`;
    if (item.selectedOtherVariant) return `other:${item.selectedOtherVariant}`;
    if (item.selectedTemp) return `temp:${item.selectedTemp}`;
    if (item.selectedVariantOption) return `variant:${item.selectedVariantOption}`;
    return '';
  };

  const applyPosStockDeduction = useCallback(async (restaurantId: string, order: Pick<Order, 'id' | 'items'>) => {
    if (!restaurantId || !order.id || !Array.isArray(order.items) || order.items.length === 0) return;

    const markerKey = `inv_${restaurantId}_sales_stock_deductions`;
    const stockKey = `stock_${restaurantId}`;
    const historyKey = `inv_${restaurantId}_history`;
    const productionKey = `inv_${restaurantId}_productions`;
    const ingredientsKey = `ingredients_${restaurantId}`;

    let deductedOrderIds: string[] = [];
    try {
      deductedOrderIds = JSON.parse(localStorage.getItem(markerKey) || '[]');
    } catch { deductedOrderIds = []; }
    if (deductedOrderIds.includes(order.id)) return;

    try {
      const [latestSettings, latestIngredients, latestStockItems] = await Promise.all([
        fetchSettingsFromServer(restaurantId),
        fetchIngredientItemsFromDb(restaurantId),
        fetchStockItemsFromDb(restaurantId),
      ]);
      const backoffice = latestSettings?.backoffice;
      if (latestStockItems && latestStockItems.length > 0) localStorage.setItem(stockKey, JSON.stringify(latestStockItems));
      else if (Array.isArray(backoffice?.stock)) localStorage.setItem(stockKey, JSON.stringify(backoffice.stock));
      if (Array.isArray(backoffice?.productions)) localStorage.setItem(productionKey, JSON.stringify(backoffice.productions));
      if (Array.isArray(backoffice?.history)) localStorage.setItem(historyKey, JSON.stringify(backoffice.history));
      if (latestIngredients) localStorage.setItem(ingredientsKey, JSON.stringify(latestIngredients));
    } catch {
      // Keep the local cache path available for offline POS use.
    }

    let stockItems: StockItemRecord[] = [];
    let productions: ProductionRecord[] = [];
    let ingredients: IngredientItem[] = [];
    let history: InventoryHistoryEntry[] = [];
    try { stockItems = JSON.parse(localStorage.getItem(stockKey) || '[]'); } catch { stockItems = []; }
    try { productions = JSON.parse(localStorage.getItem(productionKey) || '[]'); } catch { productions = []; }
    try { ingredients = JSON.parse(localStorage.getItem(ingredientsKey) || '[]'); } catch { ingredients = []; }
    try { history = JSON.parse(localStorage.getItem(historyKey) || '[]'); } catch { history = []; }

    const latestProductionByMenu = new Map<string, ProductionRecord>();
    const latestProductionByMenuVariant = new Map<string, ProductionRecord>();
    [...productions]
      .sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0))
      .forEach(production => {
        if (production.quantityProduced <= 0) return;
        if (production.appliesTo === 'variants' && production.variantKey) {
          const key = `${production.producedItemId}::${production.variantKey}`;
          if (!latestProductionByMenuVariant.has(key)) latestProductionByMenuVariant.set(key, production);
          return;
        }
        if (!latestProductionByMenu.has(production.producedItemId)) {
          latestProductionByMenu.set(production.producedItemId, production);
        }
      });

    const deltas = new Map<string, { delta: number; name: string; unit: string; detail: string }>();
    const plannedStockBalances = new Map<string, number>();
    const addDelta = (itemId: string, delta: number, name: string, unit: string, detail: string) => {
      if (!itemId || delta <= 0) return;
      const current = deltas.get(itemId);
      if (current) {
        current.delta += delta;
        current.detail = `${current.detail}; ${detail}`;
      } else {
        deltas.set(itemId, { delta, name, unit, detail });
      }
    };
    const getPlannedStockBalance = (itemId: string) => {
      if (!plannedStockBalances.has(itemId)) {
        const stockRecord = stockItems.find(stock => stock.menuItemId === itemId);
        plannedStockBalances.set(itemId, Number(stockRecord?.currentStock || 0));
      }
      return plannedStockBalances.get(itemId) || 0;
    };
    const reserveFinishedStock = (item: CartItem, quantity: number) => {
      const stockRecord = stockItems.find(stock => stock.menuItemId === item.id);
      if (!stockRecord?.stockEnabled || quantity <= 0) return 0;
      const availableStock = getPlannedStockBalance(item.id);
      const reservedQty = Math.min(availableStock, quantity);
      if (reservedQty <= 0) return 0;

      plannedStockBalances.set(item.id, availableStock - reservedQty);
      addDelta(
        item.id,
        reservedQty,
        item.name,
        stockRecord.unit || 'pcs',
        `${reservedQty} x ${item.name} from produced stock`
      );
      return reservedQty;
    };

    order.items.forEach(item => {
      const soldQty = Number(item.quantity) || 0;
      if (soldQty <= 0) return;
      const variantKey = getCartItemProductionVariantKey(item);
      const recipe = (variantKey ? latestProductionByMenuVariant.get(`${item.id}::${variantKey}`) : undefined) || latestProductionByMenu.get(item.id);
      const finishedStockQty = reserveFinishedStock(item, soldQty);
      const recipeQty = Math.max(0, soldQty - finishedStockQty);
      if (recipeQty <= 0) return;

      if (recipe && recipe.quantityProduced > 0 && Array.isArray(recipe.ingredients) && recipe.ingredients.length > 0) {
        recipe.ingredients.forEach(ingredientLine => {
          const ingredient = ingredients.find(i => i.id === ingredientLine.menuItemId);
          const stockRecord = stockItems.find(stock => stock.menuItemId === ingredientLine.menuItemId);
          if (!stockRecord?.stockEnabled) return;
          const stockQtyPerProduced = Number(ingredientLine.stockQuantityUsed ?? ingredientLine.quantityUsed) / recipe.quantityProduced;
          addDelta(
            ingredientLine.menuItemId,
            stockQtyPerProduced * recipeQty,
            ingredientLine.name,
            ingredientLine.stockUnit || getIngredientStockUnit(ingredient),
            `${recipeQty} x ${item.name} from recipe`
          );
        });
      } else {
        const stockRecord = stockItems.find(stock => stock.menuItemId === item.id);
        if (!stockRecord?.stockEnabled) return;
        addDelta(item.id, recipeQty, item.name, stockRecord.unit || 'pcs', `${recipeQty} sold`);
      }
    });

    if (deltas.size === 0) {
      localStorage.setItem(markerKey, JSON.stringify([order.id, ...deductedOrderIds].slice(0, 1000)));
      return;
    }

    const now = Date.now();
    const stockMovements: Array<{
      itemId: string;
      itemName: string;
      quantity: number;
      unit: string;
      previousStock: number;
      newStock: number;
      detail: string;
      itemType: 'menu' | 'ingredient';
    }> = [];
    deltas.forEach((deduction, itemId) => {
      const existing = stockItems.find(stock => stock.menuItemId === itemId);
      if (existing?.stockEnabled) {
        const previousStock = Number(existing.currentStock || 0);
        existing.currentStock = Math.max(0, previousStock - deduction.delta);
        stockMovements.push({
          itemId,
          itemName: deduction.name,
          quantity: deduction.delta,
          unit: deduction.unit,
          previousStock,
          newStock: existing.currentStock,
          detail: deduction.detail,
          itemType: ingredients.some(ingredient => ingredient.id === itemId) ? 'ingredient' : 'menu',
        });
      } else {
        return;
      }
      history.unshift({
        id: crypto.randomUUID(),
        action: 'POS sale stock used',
        itemName: deduction.name,
        quantity: deduction.delta,
        unit: deduction.unit,
        detail: deduction.detail,
        type: 'out',
        timestamp: now,
        reference: order.id,
      });
    });

    localStorage.setItem(stockKey, JSON.stringify(stockItems));
    localStorage.setItem(historyKey, JSON.stringify(history.slice(0, 500)));
    localStorage.setItem(markerKey, JSON.stringify([order.id, ...deductedOrderIds].slice(0, 1000)));
    saveStockItemsToDb(restaurantId, stockItems, new Set(ingredients.map(ingredient => ingredient.id))).catch(() => {});
    saveStockMovementsToDb(restaurantId, stockMovements.map(movement => ({
      itemId: movement.itemId,
      itemType: movement.itemType,
      itemName: movement.itemName,
      movementType: 'pos_sale',
      direction: 'out',
      quantity: movement.quantity,
      unit: movement.unit,
      previousStock: movement.previousStock,
      newStock: movement.newStock,
      referenceType: 'order',
      referenceId: order.id,
      detail: movement.detail,
    }))).catch(() => {});
    syncBackofficeToDb(restaurantId);
  }, []);

  const updateOrderForPos = (orderId: string, status: OrderStatus, paymentDetails?: { paymentMethod?: string; cashierName?: string; amountReceived?: number; changeAmount?: number; eReceipt?: EReceiptIssue }) => {
    return updateOrderStatus(orderId, status, undefined, undefined, paymentDetails);
  };

  // FIXED: Updated updateOrderStatus to handle printing correctly
  const updateOrderStatus = async (orderId: string, status: OrderStatus, reason?: string, note?: string, paymentDetails?: { paymentMethod?: string; cashierName?: string; amountReceived?: number; changeAmount?: number; eReceipt?: EReceiptIssue }) => {
    const existingOrderForStock = orders.find(o => o.id === orderId);
    if (status === OrderStatus.COMPLETED && existingOrderForStock && existingOrderForStock.status !== OrderStatus.COMPLETED) {
      await applyPosStockDeduction(existingOrderForStock.restaurantId, existingOrderForStock);
    }

    // Don't lock if we're just marking as ONGOING (for printing)
    const shouldLock = status !== OrderStatus.ONGOING;
    
    if (shouldLock) {
      lockedOrderIds.current.add(orderId);
    }
    
    const cancellationAt = Date.now();
    const optimisticCancelledItems = status === OrderStatus.CANCELLED && existingOrderForStock
      ? cancelOrderItemsForKds(
          existingOrderForStock.items,
          existingOrderForStock.status,
          reason || 'Order cancelled via POS',
          cancellationAt,
        )
      : undefined;

    // Update local state immediately
    setOrders(prev => prev.map(o => o.id === orderId ? { 
      ...o, 
      status, 
      ...(optimisticCancelledItems ? { items: optimisticCancelledItems } : {}),
      rejectionReason: reason, 
      rejectionNote: note,
      ...(paymentDetails ? {
        paymentMethod: paymentDetails.paymentMethod,
        cashierName: paymentDetails.cashierName,
        amountReceived: paymentDetails.amountReceived,
        changeAmount: paymentDetails.changeAmount,
      } : {}),
    } : o));
    
    // Update database
    const updatePayload: Record<string, unknown> = {
      status, 
      rejection_reason: reason, 
      rejection_note: note,
      ...(paymentDetails ? {
        payment_method: paymentDetails.paymentMethod,
        cashier_name: paymentDetails.cashierName,
        amount_received: paymentDetails.amountReceived,
        change_amount: paymentDetails.changeAmount,
      } : {}),
      ...(paymentDetails?.eReceipt ? {
        e_receipt_id: paymentDetails.eReceipt.id,
        e_receipt_snapshot: paymentDetails.eReceipt.snapshot,
      } : {}),
    };

    try {
      if (status === OrderStatus.CANCELLED) {
        let confirmedItems: CartItem[] | undefined;
        for (let attempt = 0; attempt < 4; attempt += 1) {
          const { data: current, error: fetchError } = await supabase
            .from('orders')
            .select('items,status,updated_at')
            .eq('id', orderId)
            .maybeSingle();
          if (fetchError || !current) throw fetchError || new Error('Order not found');
          const currentItems: CartItem[] = Array.isArray(current.items)
            ? current.items
            : JSON.parse(current.items || '[]');
          const cancelledItems = cancelOrderItemsForKds(
            currentItems,
            current.status as OrderStatus,
            reason || 'Order cancelled via POS',
            cancellationAt,
          );
          const { data: confirmed, error: updateError } = await supabase
            .from('orders')
            .update({ ...updatePayload, items: cancelledItems })
            .eq('id', orderId)
            .eq('updated_at', current.updated_at)
            .select('items')
            .maybeSingle();
          if (updateError) throw updateError;
          if (!confirmed) continue;
          confirmedItems = Array.isArray(confirmed.items) ? confirmed.items : JSON.parse(confirmed.items || '[]');
          break;
        }
        if (!confirmedItems) throw new Error('The order kept changing while it was being cancelled. Please retry.');
        setOrders(prev => prev.map(order => order.id === orderId ? { ...order, status, items: confirmedItems! } : order));
      } else {
        const { error: updateError } = await supabase.from('orders').update(updatePayload).eq('id', orderId);
        if (updateError && paymentDetails?.eReceipt && (updateError.code === 'PGRST204' || /e_receipt/i.test(updateError.message || ''))) {
          const { e_receipt_id, e_receipt_snapshot, ...withoutEReceipt } = updatePayload;
          const { error: retryError } = await supabase.from('orders').update(withoutEReceipt).eq('id', orderId);
          if (retryError) throw retryError;
        } else if (updateError) {
          throw updateError;
        }
      }
    } catch (error) {
      console.error('Order status update failed:', error);
      toast('Unable to update this order. Please try again.', 'error');
      void fetchOrders();
    }
    
    // Safety fallback: clear lock after 15s in case the realtime confirmation never arrives
    if (shouldLock) {
      setTimeout(() => lockedOrderIds.current.delete(orderId), 15000);
    }
  };

  const updateOrderItems = (orderId: string, items: CartItem[], total: number, remark?: string, updateNote?: string, status?: OrderStatus) => {
    setOrders(prev => {
      const updated = prev.map(o => o.id === orderId ? {
        ...o,
        items,
        total,
        ...(status !== undefined ? { status } : {}),
        ...(remark !== undefined ? { remark } : {}),
        ...(updateNote !== undefined ? { rejectionNote: updateNote } : {}),
      } : o);
      persistCache(cacheKey('qs_cache_orders'), updated);
      return updated;
    });
  };

  const toggleVendorOnline = async (restaurantId: string, currentStatus: boolean) => {
    const res = restaurants.find(r => r.id === restaurantId);
    const vendor = allUsers.find(u => u.restaurantId === restaurantId);
    
    // If master activation is disabled, cannot turn online
    if (!currentStatus && vendor && vendor.isActive === false) {
      toast("Cannot turn online: Master Activation is disabled for this vendor.", 'warning');
      return;
    }

    const newStatus = !currentStatus;
    isStatusLocked.current = true;
    setRestaurants(prev => prev.map(r => r.id === restaurantId ? { ...r, isOnline: newStatus } : r));
    const { error } = await supabase.from('restaurants').update({ is_online: newStatus }).eq('id', restaurantId);
    if (error) fetchRestaurants();
    setTimeout(() => isStatusLocked.current = false, 3000);
  };

  const addToCart = (item: CartItem) => {
    const res = restaurants.find(r => r.id === item.restaurantId);
    if (res && res.isOnline === false) { toast("This kitchen is currently offline.", 'warning'); return; }
    setCart(prev => {
      const itemConfigurationKey = getKdsItemConfigurationKey(item);
      const matchesCartVariant = (i: CartItem) => getKdsItemConfigurationKey(i) === itemConfigurationKey;
      const existing = prev.find(matchesCartVariant);
      if (existing) return prev.map(i => matchesCartVariant(i) ? { ...i, quantity: i.quantity + 1 } : i);
      return [...prev, { ...item, quantity: 1 }];
    });
  };

  const removeFromCart = (item: CartItem) => {
    setCart(prev => {
      const itemConfigurationKey = getKdsItemConfigurationKey(item);
      const matchesCartVariant = (i: CartItem) => getKdsItemConfigurationKey(i) === itemConfigurationKey;
      const existing = prev.find(matchesCartVariant);
      if (existing && existing.quantity > 1) return prev.map(i => matchesCartVariant(i) ? { ...i, quantity: i.quantity - 1 } : i);
      return prev.filter(i => !matchesCartVariant(i));
    });
  };

  // --- MENU ITEM HANDLERS ---
  const handleUpdateMenuItem = async (restaurantId: string, item: MenuItem) => {
    const { error } = await supabase.from('menu_items').update({
      name: item.name,
      description: item.description,
      price: item.price,
      image: item.image,
      category: item.category,
      is_archived: item.isArchived,
      sizes: item.sizes,
      temp_options: item.tempOptions || { enabled: false, hot: 0, cold: 0, options: [] },
      other_variants: {
        name: item.otherVariantName,
        options: item.otherVariants,
        enabled: item.otherVariantsEnabled,
        linkedModifiers: item.linkedModifiers || [],
        variantOptions: item.variantOptions || { enabled: false, options: [] },
        cost: item.cost ?? 0,
        autoCostFromProduction: item.autoCostFromProduction ?? false,
        sku: item.sku ?? '',
        barcode: item.barcode ?? '',
        soldBy: item.soldBy ?? 'each',
        trackStock: item.trackStock ?? false,
        color: item.color ?? null,
        onlineDisabled: item.onlineDisabled ?? false,
        onlinePrice: item.onlinePrice ?? null,
        mixAndMatch: item.mixAndMatch || { enabled: false, selections: [] },
        promotionDiscount: normalizeMenuPromotionDiscount(item.promotionDiscount || getDefaultPromotionDiscount()),
      },
      add_ons: item.addOns || []
    }).eq('id', item.id);
    
    if (error) {
      toast("Error updating menu item: " + error.message, 'error');
      console.error("Update error:", error);
    } else {
      fetchRestaurants();
    }
  };

  const handleAddMenuItem = async (restaurantId: string, item: MenuItem) => {
    const { error } = await supabase.from('menu_items').insert({
      id: item.id,
      restaurant_id: restaurantId,
      name: item.name,
      description: item.description,
      price: item.price,
      image: item.image,
      category: item.category,
      is_archived: false,
      sizes: item.sizes,
      temp_options: item.tempOptions || { enabled: false, hot: 0, cold: 0, options: [] },
      other_variants: {
        name: item.otherVariantName,
        options: item.otherVariants,
        enabled: item.otherVariantsEnabled,
        linkedModifiers: item.linkedModifiers || [],
        variantOptions: item.variantOptions || { enabled: false, options: [] },
        cost: item.cost ?? 0,
        autoCostFromProduction: item.autoCostFromProduction ?? false,
        sku: item.sku ?? '',
        barcode: item.barcode ?? '',
        soldBy: item.soldBy ?? 'each',
        trackStock: item.trackStock ?? false,
        color: item.color ?? null,
        onlineDisabled: item.onlineDisabled ?? false,
        onlinePrice: item.onlinePrice ?? null,
        mixAndMatch: item.mixAndMatch || { enabled: false, selections: [] },
        promotionDiscount: normalizeMenuPromotionDiscount(item.promotionDiscount || getDefaultPromotionDiscount()),
      },
      add_ons: item.addOns || []
    });
    
    if (error) {
      toast("Error adding menu item: " + error.message, 'error');
      console.error("Add error:", error);
    } else {
      fetchRestaurants();
    }
  };

  const handleCopyMenuItems = async (restaurantId: string, items: MenuItem[]): Promise<number> => {
    if (!restaurantId || items.length === 0) return 0;
    const copyJson = <T,>(value: T): T => (
      value === undefined || value === null ? value : JSON.parse(JSON.stringify(value))
    );
    const restaurantList = restaurantsRef.current;
    const targetRestaurant = restaurantList.find(restaurant => restaurant.id === restaurantId);

    const mergedCategories = [...(targetRestaurant?.categories || [])];
    const mergedModifiers = [...(targetRestaurant?.modifiers || [])];
    const mergedAddOnItems = [...(targetRestaurant?.addOnItems || [])];
    let shouldUpdateRestaurantMeta = false;

    const addCategory = (name?: string) => {
      const trimmed = (name || '').trim();
      if (!trimmed || mergedCategories.some(category => category.name.toLowerCase() === trimmed.toLowerCase())) return;
      mergedCategories.push({ name: trimmed });
      shouldUpdateRestaurantMeta = true;
    };

    const addModifier = (modifier: any) => {
      const name = String(modifier?.name || '').trim();
      if (!name || mergedModifiers.some(existing => existing.name.toLowerCase() === name.toLowerCase())) return;
      mergedModifiers.push(copyJson(modifier));
      shouldUpdateRestaurantMeta = true;
    };

    const addOnItem = (addOn: any) => {
      const name = String(addOn?.name || '').trim();
      if (!name || mergedAddOnItems.some(existing => existing.name.toLowerCase() === name.toLowerCase())) return;
      mergedAddOnItems.push(copyJson(addOn));
      shouldUpdateRestaurantMeta = true;
    };

    items.forEach(item => {
      addCategory(item.category);
      const sourceRestaurant = restaurantList.find(restaurant => restaurant.menu.some(menuItem => menuItem.id === item.id));
      const linkedModifierNames = new Set([...(item.linkedModifiers || []), item.otherVariantName].filter(Boolean));
      sourceRestaurant?.modifiers
        ?.filter(modifier => linkedModifierNames.has(modifier.name))
        .forEach(addModifier);
      const itemAddOnNames = new Set((item.addOns || []).map(addOn => addOn.name));
      sourceRestaurant?.addOnItems
        ?.filter(addOn => itemAddOnNames.has(addOn.name))
        .forEach(addOnItem);
    });

    if (shouldUpdateRestaurantMeta) {
      const { error: metaError } = await supabase.from('restaurants').update({
        categories: mergedCategories,
        modifiers: mergedModifiers,
        add_on_items: mergedAddOnItems,
      }).eq('id', restaurantId);
      if (metaError) {
        console.error("Copy menu metadata error:", metaError);
        throw new Error("Error copying menu metadata: " + metaError.message);
      }
    }

    const rows = items.map(item => ({
      id: crypto.randomUUID(),
      restaurant_id: restaurantId,
      name: item.name,
      description: item.description,
      price: item.price,
      image: item.image,
      category: item.category,
      is_archived: item.isArchived ?? false,
      sizes: copyJson(item.sizes || []),
      temp_options: copyJson(item.tempOptions || { enabled: false, hot: 0, cold: 0, options: [] }),
      other_variants: {
        name: item.otherVariantName,
        options: copyJson(item.otherVariants || []),
        enabled: item.otherVariantsEnabled,
        linkedModifiers: copyJson(item.linkedModifiers || []),
        variantOptions: copyJson(item.variantOptions || { enabled: false, options: [] }),
        cost: item.cost ?? 0,
        autoCostFromProduction: item.autoCostFromProduction ?? false,
        sku: item.sku ?? '',
        barcode: item.barcode ?? '',
        soldBy: item.soldBy ?? 'each',
        trackStock: item.trackStock ?? false,
        color: item.color ?? null,
        onlineDisabled: item.onlineDisabled ?? false,
        onlinePrice: item.onlinePrice ?? null,
        mixAndMatch: copyJson(item.mixAndMatch || { enabled: false, selections: [] }),
        promotionDiscount: copyJson(normalizeMenuPromotionDiscount(item.promotionDiscount || getDefaultPromotionDiscount())),
      },
      add_ons: copyJson(item.addOns || [])
    }));

    const { error } = await supabase.from('menu_items').insert(rows);
    if (error) {
      console.error("Copy menu error:", error);
      throw new Error("Error copying menu items: " + error.message);
    }

    await fetchRestaurants();
    return rows.length;
  };

  const handleDeleteMenuItem = async (restaurantId: string, itemId: string) => {
    const { error } = await supabase.from('menu_items').delete().eq('id', itemId).eq('restaurant_id', restaurantId);
    if (!error) fetchRestaurants();
  };

  // --- VENDOR & HUB HANDLERS ---
  const handleAddVendor = async (user: User, restaurant: Restaurant): Promise<string | null> => {
    const userId = crypto.randomUUID();
    const resId = crypto.randomUUID();
    
    try {
      // STEP 1: Insert restaurant FIRST with NULL vendor_id (temporary)
      console.log("1. Inserting restaurant with NULL vendor_id...");
      const { error: resError } = await supabase.from('restaurants').insert({
        id: resId, 
        name: restaurant.name, 
        logo: restaurant.logo || '',
        vendor_id: null,
        location_name: restaurant.location, 
        is_online: true,
        settings: { features: { groupMenuByCategory: false } },
        slug: restaurant.slug || null
      });
      
      if (resError) { 
        toast("Error adding restaurant: " + resError.message, 'error');
        console.error("Restaurant error:", resError);
        return null; 
      }
      
      console.log("2. Restaurant inserted successfully");
      
      // STEP 2: Insert user with the restaurant_id
      const { error: userError } = await supabase.from('users').insert({
        id: userId, 
        username: user.username, 
        password: user.password, 
        role: 'VENDOR',
        restaurant_id: resId,
        is_active: true, 
        email: user.email || '', 
        phone: user.phone || ''
      });
      
      if (userError) { 
        toast("Error adding user: " + userError.message, 'error');
        console.error("User error:", userError);
        
        // Rollback: delete the restaurant we just created
        await supabase.from('restaurants').delete().eq('id', resId);
        return null; 
      }
      
      console.log("3. User inserted successfully");
      
      // STEP 3: Update restaurant with the correct vendor_id
      const { error: updateError } = await supabase
        .from('restaurants')
        .update({ vendor_id: userId })
        .eq('id', resId);
      
      if (updateError) {
        console.error("Update error:", updateError);
        toast("Restaurant created but couldn't link vendor. Please check manually.", 'warning');
      } else {
        console.log("4. Restaurant updated with vendor_id successfully");
        toast("Vendor added successfully!", 'success');
      }
      
      fetchUsers(); 
      fetchRestaurants();

      return resId;
      
    } catch (error) {
      console.error("Unexpected error:", error);
      toast("An unexpected error occurred", 'error');
      return null;
    }
  };

  const handleUpdateVendor = async (user: User, restaurant: Restaurant) => {
    const userUpdate: any = {
      username: user.username,
      email: user.email,
      phone: user.phone,
      is_active: user.isActive
    };
    
    // Only update password if a new one is provided
    if (user.password) {
      userUpdate.password = user.password;
    }

    const { error: userError } = await supabase.from('users').update(userUpdate).eq('id', user.id);
    
    // If deactivating vendor, also set restaurant offline
    const resUpdate: any = {
      name: restaurant.name, 
      logo: restaurant.logo, 
      location_name: restaurant.location,
      slug: restaurant.slug || null
    };
    if (user.isActive === false) {
      resUpdate.is_online = false;
    }

    const { error: resError } = await supabase.from('restaurants').update(resUpdate).eq('id', restaurant.id);
    if (userError || resError) toast("Error updating vendor", 'error');
    fetchUsers(); fetchRestaurants();
  };

  const handleDeleteVendor = async (userId: string, restaurantId: string) => {
    try {
      // Use RPC function which runs with SECURITY DEFINER to bypass RLS
      const { data, error } = await supabase.rpc('delete_vendor', {
        p_user_id: userId,
        p_restaurant_id: restaurantId || null
      });

      if (error) {
        toast('Error deleting vendor: ' + error.message, 'error');
        throw error;
      }

      if (data && !data.success) {
        toast(data.message || 'Delete failed — records may still exist.', 'error');
        throw new Error(data.message);
      }

      toast('Vendor deleted successfully!', 'success');
      // Remove from local state immediately for responsive UI
      setAllUsers(prev => prev.filter(u => u.id !== userId));
      fetchUsers(); fetchRestaurants();
    } catch (error: any) {
      console.error('Delete vendor error:', error);
      throw error;
    }
  };

  const handleAddLocation = async (area: Area) => {
    const id = crypto.randomUUID();
    try {
      console.log("Adding hub:", area);
      const { error } = await supabase.from('areas').insert({
        id, name: area.name, city: area.city, state: area.state, code: area.code, is_active: true
      });
      
      if (error) {
        console.error("Hub insert error:", error);
        toast("Error adding hub: " + error.message, 'error');
        return;
      }
      
      console.log("Hub inserted successfully, fetching locations...");
      toast("Hub registered successfully!", 'success');
      await fetchLocations();
    } catch (error: any) {
      console.error("Unexpected error adding hub:", error);
      toast("Unexpected error: " + error.message, 'error');
    }
  };

  const handleUpdateLocation = async (area: Area) => {
    try {
      console.log("Updating hub:", area);
      const { error } = await supabase.from('areas').update({
        name: area.name, city: area.city, state: area.state, code: area.code, is_active: area.isActive
      }).eq('id', area.id);
      
      if (error) {
        console.error("Hub update error:", error);
        toast("Error updating hub: " + error.message, 'error');
        return;
      }
      
      console.log("Hub updated successfully, fetching locations...");
      toast("Hub updated successfully!", 'success');
      await fetchLocations();
    } catch (error: any) {
      console.error("Unexpected error updating hub:", error);
      toast("Unexpected error: " + error.message, 'error');
    }
  };

  const handleDeleteLocation = async (areaId: string) => {
    try {
      console.log("Deleting hub:", areaId);

      // Find the area's name so we can unlink restaurants and orders that reference it
      const areaToDelete = locations.find(l => l.id === areaId);
      if (areaToDelete) {
        const { error: unlinkRestaurantsError } = await supabase
          .from('restaurants')
          .update({ location_name: null })
          .eq('location_name', areaToDelete.name);
        if (unlinkRestaurantsError) {
          console.error("Error unlinking restaurants from hub:", unlinkRestaurantsError);
          toast("Error unlinking restaurants from hub: " + unlinkRestaurantsError.message, 'error');
          return;
        }

        const { error: unlinkOrdersError } = await supabase
          .from('orders')
          .update({ location_name: null })
          .eq('location_name', areaToDelete.name);
        if (unlinkOrdersError) {
          console.error("Error unlinking orders from hub:", unlinkOrdersError);
          toast("Error unlinking orders from hub: " + unlinkOrdersError.message, 'error');
          return;
        }
      }

      const { error } = await supabase.from('areas').delete().eq('id', areaId);
      
      if (error) {
        console.error("Hub delete error:", error);
        toast("Error deleting hub: " + error.message, 'error');
        return;
      }
      
      console.log("Hub deleted successfully, fetching locations...");
      toast("Hub deleted successfully!", 'success');
      await fetchLocations();
      await fetchRestaurants();
    } catch (error: any) {
      console.error("Unexpected error deleting hub:", error);
      toast("Unexpected error: " + error.message, 'error');
    }
  };

  const onFetchPaginatedOrders = async (filters: ReportFilters, page: number, pageSize: number, includeSummary = true, includeItems = true): Promise<ReportResponse> => {
    // Include timezone offset for proper date filtering
    const tzOffset = new Date().getTimezoneOffset();
    const params = new URLSearchParams({
      ...filters as any,
      timezoneOffsetMinutes: tzOffset.toString(),
      page: page.toString(),
      limit: pageSize.toString(),
      includeSummary: includeSummary.toString(),
      includeItems: includeItems.toString(),
    });
    const response = await fetch(`/api/orders/report?${params.toString()}`);
    if (!response.ok) throw new Error('Failed to fetch report');
    return await response.json();
  };

  const onFetchAllFilteredOrders = useCallback(async (filters: ReportFilters, includeItems = true): Promise<Order[]> => {
    // Include timezone offset for proper date filtering
    const tzOffset = new Date().getTimezoneOffset();
    const params = new URLSearchParams({
      ...filters as any,
      timezoneOffsetMinutes: tzOffset.toString(),
      page: '1',
      limit: '10000',
      includeSummary: 'true',
      includeBreakdowns: 'false',
      includeItems: includeItems.toString(),
      export: 'true',
    });
    const response = await fetch(`/api/orders/report?${params.toString()}`);
    if (!response.ok) {
      const body = await response.json().catch(() => ({}));
      throw new Error(body.error || 'Failed to export report');
    }
    const data = await response.json();
    return data.orders;
  }, []);

  const onFetchBackOfficeOrders = useCallback(async (filters: ReportFilters, signal?: AbortSignal): Promise<Order[]> => {
    const pageSize = 1000;
    const maximumPages = 10;
    const allOrders: Order[] = [];

    // Dashboard browsing is not a report download, so do not use export mode
    // or apply plan download-history restrictions. Read only the selected date
    // range in API-sized pages.
    for (let page = 1; page <= maximumPages; page += 1) {
      const params = new URLSearchParams({
        ...filters as any,
        timezoneOffsetMinutes: new Date().getTimezoneOffset().toString(),
        page: page.toString(),
        limit: pageSize.toString(),
        includeSummary: 'false',
        includeBreakdowns: 'false',
        includeItems: 'true',
        mode: 'dashboard-orders',
      });
      const response = await fetch(`/api/orders/report?${params.toString()}`, { signal });
      if (!response.ok) {
        const body = await response.json().catch(() => ({}));
        throw new Error(body.error || 'Failed to load Back Office orders');
      }
      const data: ReportResponse = await response.json();
      allOrders.push(...(data.orders || []));
      if ((data.orders || []).length < pageSize) break;
    }

    return allOrders;
  }, []);

  const onFetchBackOfficeSummary = useCallback(async (filters: ReportFilters, signal?: AbortSignal) => {
    const params = new URLSearchParams({
      ...filters as any,
      timezoneOffsetMinutes: new Date().getTimezoneOffset().toString(),
      mode: 'summary',
      includeBreakdowns: 'false',
    });
    const response = await fetch(`/api/orders/report?${params.toString()}`, { signal });
    if (!response.ok) {
      const body = await response.json().catch(() => ({}));
      throw new Error(body.error || 'Failed to load Back Office summary');
    }
    return await response.json();
  }, []);

  const onFetchBackOfficeComparison = useCallback(async (filters: ReportFilters, signal?: AbortSignal) => {
    const params = new URLSearchParams({
      ...filters as any,
      timezoneOffsetMinutes: new Date().getTimezoneOffset().toString(),
      mode: 'dashboard-comparison',
      includeBreakdowns: 'false',
    });
    const response = await fetch(`/api/orders/report?${params.toString()}`, { signal });
    if (!response.ok) {
      const body = await response.json().catch(() => ({}));
      throw new Error(body.error || 'Failed to load Back Office comparison');
    }
    return await response.json();
  }, []);

  const onFetchBackOfficeOrderChanges = useCallback(async (
    filters: ReportFilters,
    updatedSince: string,
    signal?: AbortSignal,
  ): Promise<{ orders: Order[]; syncCursor: string }> => {
    const tzOffset = new Date().getTimezoneOffset();
    const pageSize = 200;
    const maximumPages = 50;
    const changedOrders = new Map<string, Order>();
    let syncCursor = updatedSince;

    // Incremental reads use normal 200-row pages. Most refreshes finish in one
    // small request, while unusually large change sets are fetched page by page
    // instead of asking the API to allocate a 10,000-row response.
    for (let page = 1; page <= maximumPages; page += 1) {
      const params = new URLSearchParams({
        ...filters as any,
        timezoneOffsetMinutes: tzOffset.toString(),
        page: page.toString(),
        limit: pageSize.toString(),
        includeSummary: 'false',
        includeBreakdowns: 'false',
        includeItems: 'true',
        mode: 'changes',
        updatedSince,
      });
      const response = await fetch(`/api/orders/report?${params.toString()}`, { signal });
      if (!response.ok) {
        const body = await response.json().catch(() => ({}));
        throw new Error(body.error || 'Failed to refresh Back Office orders');
      }
      const data: ReportResponse = await response.json();
      (data.orders || []).forEach(order => changedOrders.set(order.id, order));
      syncCursor = data.syncCursor || syncCursor;
      if ((data.orders || []).length < pageSize) break;
    }

    return { orders: Array.from(changedOrders.values()), syncCursor };
  }, []);

  const onFetchStats = async (filters: ReportFilters): Promise<any> => {
    // Include timezone offset for proper date filtering
    const tzOffset = new Date().getTimezoneOffset();
    const params = new URLSearchParams({
      ...filters as any,
      timezoneOffsetMinutes: tzOffset.toString(),
      mode: 'summary',
      includeBreakdowns: 'false',
    });
    const response = await fetch(`/api/orders/report?${params.toString()}`);
    if (!response.ok) throw new Error('Failed to fetch report');
    const data = await response.json();
    return data;
  };

  const onFetchAdminDashboardAnalytics = async (filters: ReportFilters): Promise<AdminDashboardAnalytics> => {
    const params = new URLSearchParams({
      ...filters as any,
      timezoneOffsetMinutes: new Date().getTimezoneOffset().toString(),
      mode: 'dashboard',
    });
    const response = await fetch(`/api/orders/report?${params.toString()}`);
    if (!response.ok) {
      const body = await response.json().catch(() => ({}));
      throw new Error(body.error || 'Failed to fetch dashboard analytics');
    }
    return await response.json();
  };

    /**
     * Initialize order number tracker from database on app start
     * Ensures offline orders continue sequence from last online order
     */
    const initializeOrderNumberTracker = async () => {
      if (!currentUser?.restaurantId) return;
      try {
        let restaurantSource = restaurants;
        let locationSource = locations;
        if (restaurantSource.length === 0) {
          try {
            restaurantSource = JSON.parse(localStorage.getItem(cacheKey('qs_cache_restaurants')) || '[]');
          } catch { restaurantSource = []; }
        }
        if (locationSource.length === 0) {
          try {
            locationSource = JSON.parse(localStorage.getItem(cacheKey('qs_cache_locations')) || '[]');
          } catch { locationSource = []; }
        }

        const restaurantList = restaurantSource.filter(r => r.id === currentUser.restaurantId);
        if (restaurantList.length === 0) return;
        for (const restaurant of restaurantList) {
          const code = resolveOrderCode(restaurant, locationSource);
          const { data: recentOrders, error } = await supabase.from('orders')
            .select('id')
            .eq('restaurant_id', currentUser.restaurantId)
            .ilike('id', `${code}%`)
            .order('id', { ascending: false })
            .limit(50);
          if (!error && recentOrders && recentOrders.length > 0) {
            for (const order of recentOrders) {
              const num = offlineQueue.extractOrderNumber(order.id, code);
              if (num > 0) {
                offlineQueue.rememberOrderId(code, order.id);
                console.log(`[INIT] Tracker for ${code}: highest=${num}`);
                break;
              }
            }
          }
        }
      } catch (error) {
        console.error('Failed to initialize tracker:', error);
      }
    };

  /**
   * Insert a single order row, falling back without optional columns if the
   * schema cache doesn't yet include them.
   */
  const insertOrderSafe = async (row: Record<string, unknown>): Promise<{ error: any }> => {
    const { error } = await supabase.from('orders').insert([row]);
    if (error && (error.code === 'PGRST204' || /order_source|dining_type|e_receipt/i.test(error.message || ''))) {
      console.warn('Optional order columns missing – retrying without order_source/dining_type');
      const { order_source, dining_type, e_receipt_id, e_receipt_snapshot, ...rowWithout } = row;
      return supabase.from('orders').insert([rowWithout]);
    }
    return { error };
  };

  /**
   * Sync offline orders to Supabase when back online
   */
  const syncOfflineOrders = async () => {
    if (isSyncingOfflineOrdersRef.current) return;
    const unsyncedOrders = offlineQueue.getUnsyncedOrders();
    setPendingOfflineOrdersCount(unsyncedOrders.length);
    if (unsyncedOrders.length === 0) return;

    isSyncingOfflineOrdersRef.current = true;
    console.log(`Syncing ${unsyncedOrders.length} offline orders...`);

    try {
      // First, fetch the highest order number for each restaurant/code combination from the database
      // This ensures we don't create duplicates
      const restaurantCodes = new Map<string, Set<string>>(); // restaurant_id -> codes
      for (const order of unsyncedOrders) {
        if (!restaurantCodes.has(order.restaurant_id)) {
          restaurantCodes.set(order.restaurant_id, new Set());
        }
        const res = restaurants.find(r => r.id === order.restaurant_id);
        const code = resolveOrderCode(res, locations);
        restaurantCodes.get(order.restaurant_id)!.add(code);
      }

      // Update local tracker with actual DB values for each restaurant/code
      for (const [restaurantId, codes] of restaurantCodes) {
        for (const code of codes) {
          try {
            // Check last 50 orders to find highest new-format sequential order
            const { data: recentOrders, error } = await supabase.from('orders')
              .select('id')
              .eq('restaurant_id', restaurantId)
              .ilike('id', `${code}%`)
              .order('id', { ascending: false })
              .limit(50);

            if (!error && recentOrders && recentOrders.length > 0) {
              // Find the first new-format order
              for (const order of recentOrders) {
                const lastNum = offlineQueue.extractOrderNumber(order.id, code);
                if (lastNum > 0) {
                  offlineQueue.rememberOrderId(code, order.id);
                  console.log(`Updated tracker for ${code} (restaurant ${restaurantId}): highest sequential number is ${lastNum} from ${order.id}`);
                  break;
                }
              }
            }
          } catch (err) {
            console.error(`Failed to fetch last order for ${code}:`, err);
          }
        }
      }

      // Now sync all orders, regenerating IDs if they conflict
      for (const offlineOrder of unsyncedOrders) {
        try {
          const res = restaurants.find(r => r.id === offlineOrder.restaurant_id);
          const code = resolveOrderCode(res, locations);
          let orderId = offlineOrder.id;
          let retries = 0;
          const maxRetries = 5;

          // Try to insert; if duplicate, regenerate ID and retry
          while (retries < maxRetries) {
            const { error } = await insertOrderSafe({
              id: orderId,
              items: offlineOrder.items,
              total: offlineOrder.total,
              status: offlineOrder.status,
              timestamp: offlineOrder.timestamp,
              customer_id: offlineOrder.customer_id,
              restaurant_id: offlineOrder.restaurant_id,
              table_number: offlineOrder.table_number,
              dining_type: offlineOrder.dining_type ?? null,
              location_name: offlineOrder.location_name,
              remark: offlineOrder.remark,
              payment_method: offlineOrder.payment_method,
              cashier_name: offlineOrder.cashier_name,
              amount_received: offlineOrder.amount_received ?? null,
              change_amount: offlineOrder.change_amount ?? null,
              order_source: offlineOrder.order_source ?? null,
              e_receipt_id: offlineOrder.e_receipt_id ?? null,
              e_receipt_snapshot: offlineOrder.e_receipt_snapshot ?? null
            });

            if (!error) {
              console.log(`Successfully synced order ${orderId}`);
              offlineQueue.rememberOrderId(code, orderId);
              offlineQueue.markOrderAsSynced(offlineOrder.id);
              setPendingOfflineOrdersCount(offlineQueue.getUnsyncedOrders().length);
              break;
            } else if (error.code === '23505') {
              // Duplicate key error - generate new ID
              retries++;
              const nextNum = offlineQueue.getNextOrderNumber(code);
              orderId = `${code}${String(nextNum).padStart(7, '0')}`;
              offlineQueue.rememberOrderId(code, orderId);
              console.warn(`Duplicate order ID, regenerating to ${orderId} (attempt ${retries})`);
            } else {
              console.error(`Failed to sync order ${orderId}:`, error.message);
              break;
            }
          }

          if (retries >= maxRetries) {
            console.error(`Failed to sync order ${offlineOrder.id} after ${maxRetries} retries`);
          }
        } catch (err) {
          console.error(`Error syncing order ${offlineOrder.id}:`, err);
        }
      }

      // Refresh orders list after syncing
      await fetchOrders();
    } finally {
      isSyncingOfflineOrdersRef.current = false;
      setPendingOfflineOrdersCount(offlineQueue.getUnsyncedOrders().length);
    }
  };

  const placePosOrder = async (items: CartItem[], remark: string, tableNumber: string, diningType?: string, paymentMethod?: string, cashierName?: string, amountReceived?: number, eReceipt?: EReceiptIssue, sendToKitchen = true): Promise<string> => {
    if (items.length === 0 || !currentUser?.restaurantId) return '';
    
    const res = restaurants.find(r => r.id === currentUser.restaurantId);
    const routingRestaurant = await getFreshRestaurantForOrderRouting(currentUser.restaurantId, res);
    const kitchenItems = sendToKitchen
      ? withInitialKitchenItemStatuses(routingRestaurant, items)
      : items.map(item => ({ ...item, status: OrderStatus.COMPLETED, kitchenStartedAt: undefined, kitchenCookedAt: undefined }));
    const kitchenOrderStatus = sendToKitchen ? getInitialKitchenOrderStatus(kitchenItems) : OrderStatus.COMPLETED;
    const code = resolveOrderCode(res, locations);
   
     console.log(`[ORDER] Placing order - Restaurant: ${res?.name}, Location: ${res?.location}, Code: ${code}, Online: ${offlineQueue.isOnline()}`);
    
    // Calculate total
    const total = Number(eReceipt?.snapshot?.total ?? items.reduce((acc, item) => acc + (item.price * item.quantity), 0));

    const queuePosOrderForSync = (orderId: string, reason: string): string => {
      const offlineOrder: offlineQueue.OfflineOrder = {
        id: orderId,
        items: kitchenItems,
        total,
        status: kitchenOrderStatus,
        timestamp: Date.now(),
        customer_id: 'pos_user',
        restaurant_id: currentUser.restaurantId!,
        table_number: tableNumber,
        dining_type: diningType,
        location_name: res?.location || 'Unspecified',
        remark,
        payment_method: paymentMethod,
        cashier_name: cashierName,
        amount_received: amountReceived,
        change_amount: amountReceived != null ? Math.max(0, amountReceived - total) : undefined,
        order_source: 'counter',
        e_receipt_id: eReceipt?.id,
        e_receipt_snapshot: eReceipt?.snapshot,
        createdAt: Date.now(),
        synced: false
      };

      offlineQueue.addOfflineOrder(offlineOrder);
      offlineQueue.rememberOrderId(code, orderId);
      setPendingOfflineOrdersCount(prevCount => prevCount + 1);
      void applyPosStockDeduction(currentUser.restaurantId!, { id: orderId, items });
      console.log(`Order queued for later sync (${reason}): ${orderId}`);
      return orderId;
    };

    // Check if user is online
    if (!offlineQueue.isOnline()) {
      console.warn('User is offline - queueing order locally');
      
      // Get next sequential number from local tracker
      const nextNum = offlineQueue.getNextOrderNumber(code);
      const orderId = `${code}${String(nextNum).padStart(7, '0')}`;
      offlineQueue.rememberOrderId(code, orderId);
      return queuePosOrderForSync(orderId, 'offline');
    }

    // User is online - proceed with normal flow
    let nextNum = 1;
    try {
      // Query for recent orders and find the HIGHEST new-format sequential order
      // (ignoring old timestamp-based orders)
      const queryResult = await withTimeout(
        supabase.from('orders')
          .select('id')
          .eq('restaurant_id', currentUser.restaurantId)
          .ilike('id', `${code}%`)
          .order('id', { ascending: false })
          .limit(50),
        7000
      );

      if (!queryResult) throw new Error('Order number lookup timed out');
      const { data: recentOrders, error: queryError } = queryResult;

      console.log(`Queried last 50 orders for restaurant ${currentUser.restaurantId}, code ${code}`);

      if (!queryError && recentOrders && recentOrders.length > 0) {
        // Find the first new-format order (extractOrderNumber returns 0 for old format)
        for (const order of recentOrders) {
          const num = offlineQueue.extractOrderNumber(order.id, code);
          if (num > 0) {
            nextNum = num + 1;
            console.log(`Found new-format order ${order.id}, nextNum will be ${nextNum}`);
            break;
          }
        }
        
        if (nextNum === 1) {
          console.log(`No new-format orders found in last 50, will start fresh at IOI0000001`);
        }
      } else {
        console.warn(`No existing orders found for code ${code}`, queryError);
      }
      
      // Respect any locally reserved offline IDs that are waiting to sync.
      nextNum = Math.max(nextNum, offlineQueue.getNextOrderNumber(code));
    } catch (error) {
      console.error('Error fetching last order number:', error);
      // If we can't reach the server, fall back to offline mode
      const localNextNum = offlineQueue.getNextOrderNumber(code);
      const orderId = `${code}${String(localNextNum).padStart(7, '0')}`;
      offlineQueue.rememberOrderId(code, orderId);
      return queuePosOrderForSync(orderId, 'connection error');
    }

    const orderId = `${code}${String(nextNum).padStart(7, '0')}`;

    const orderToInsert = {
      id: orderId,
      items: kitchenItems,
      total: total,
      status: kitchenOrderStatus,
      timestamp: Date.now(),
      customer_id: 'pos_user',
      restaurant_id: currentUser.restaurantId,
      table_number: tableNumber,
      dining_type: diningType || null,
      location_name: res?.location || 'Unspecified',
      remark: remark,
      payment_method: paymentMethod || null,
      cashier_name: cashierName || null,
      amount_received: amountReceived ?? null,
      change_amount: amountReceived != null ? Math.max(0, amountReceived - total) : null,
      order_source: 'counter',
      e_receipt_id: eReceipt?.id || null,
      e_receipt_snapshot: eReceipt?.snapshot || null
    };

    const insertResult = await withTimeout(insertOrderSafe(orderToInsert), 10000);
    if (!insertResult) {
      console.warn(`Order insert timed out, queueing ${orderId} for retry`);
      return queuePosOrderForSync(orderId, 'insert timeout');
    }

    const { error } = insertResult;
    if (error) {
      console.error('Failed to insert order:', error);
      queuePosOrderForSync(orderId, 'insert error');
    } else {
      // Successfully inserted - update tracker to remember this number
      offlineQueue.rememberOrderId(code, orderId);
      await applyPosStockDeduction(currentUser.restaurantId, { id: orderId, items: kitchenItems });
      console.log(`Order ${orderId} successfully created online`);
    }
    
    // Return the order ID so it can be used for printing
    return orderId;
  };

  const placeTablesideOrder = async (orderData: { items: CartItem[]; total: number; tableNumber: string; remark: string; orderSource: OrderSource }) => {
    if (orderData.items.length === 0 || !currentUser?.restaurantId) return;
    const plan = vendorSubscriptions[currentUser.restaurantId];
    if (isSubscriptionAccessLocked(plan) || !['pro','pro_plus'].includes(plan?.plan_id)) {
      throw new Error('Tableside orders require an active Pro or Pro Plus plan.');
    }
    const res = restaurants.find(r => r.id === currentUser.restaurantId);
    const routingRestaurant = await getFreshRestaurantForOrderRouting(currentUser.restaurantId, res);
    const code = resolveOrderCode(res, locations);

    let nextNum = 1;
    const { data: recentOrders } = await supabase.from('orders')
      .select('id')
      .eq('restaurant_id', currentUser.restaurantId)
      .ilike('id', `${code}%`)
      .order('id', { ascending: false })
      .limit(50);

    if (recentOrders && recentOrders.length > 0) {
      for (const order of recentOrders) {
        const num = offlineQueue.extractOrderNumber(order.id, code);
        if (num > 0) { nextNum = num + 1; break; }
      }
    }

    const orderId = `${code}${String(nextNum).padStart(7, '0')}`;
    const kitchenItems = withInitialKitchenItemStatuses(routingRestaurant, orderData.items);
    const orderToInsert = {
      id: orderId,
      items: kitchenItems,
      total: orderData.total,
      status: getInitialKitchenOrderStatus(kitchenItems),
      timestamp: Date.now(),
      customer_id: 'tableside_user',
      restaurant_id: currentUser.restaurantId,
      table_number: orderData.tableNumber,
      dining_type: 'Dine-in',
      location_name: res?.location || 'Unspecified',
      remark: orderData.remark,
      cashier_name: currentUser.username,
      order_source: orderData.orderSource || 'tableside',
    };

    const { error } = await insertOrderSafe(orderToInsert);
    if (error) throw new Error(error.message || 'Failed to place order');

    // Update local orders state immediately so tableside/order-taker UIs reflect the new order
    const newOrder: Order = {
      id: orderId,
      items: kitchenItems,
      total: Number(orderData.total || 0),
      status: getInitialKitchenOrderStatus(kitchenItems),
      timestamp: Date.now(),
      customerId: 'tableside_user',
      restaurantId: currentUser.restaurantId!,
      tableNumber: orderData.tableNumber,
      diningType: 'Dine-in',
      locationName: res?.location || 'Unspecified',
      remark: orderData.remark,
      rejectionReason: undefined,
      rejectionNote: undefined,
      paymentMethod: undefined,
      cashierName: currentUser.username,
      amountReceived: undefined,
      changeAmount: undefined,
      orderSource: orderData.orderSource || 'tableside'
    };

    setOrders(prev => {
      const updated = [newOrder, ...prev].slice(0, 200);
      persistCache(cacheKey('qs_cache_orders'), updated);
      return updated;
    });

    // Remember this id for offline tracker and ensure lastOrderTimestamp is up-to-date
    rememberKnownOrderId(newOrder.restaurantId, newOrder.id);
    if (newOrder.timestamp > lastOrderTimestampRef.current) lastOrderTimestampRef.current = newOrder.timestamp;

    offlineQueue.rememberOrderId(code, orderId);
  };

  const updateRestaurantSettings = async (restaurantId: string, settings: any) => {
    // Attempt to update Supabase, but handle missing column error gracefully
    const { error } = await supabase
      .from('restaurants')
      .update({ settings })
      .eq('id', restaurantId);
    
    if (error) {
      console.warn('Supabase settings update failed (likely missing column):', error.message);
      // We still update local state so the UI responds
    }
    
    // Save to localStorage as a fallback for persistence in this environment
    localStorage.setItem(`qs_settings_${restaurantId}`, JSON.stringify(settings));
    
    setRestaurants(prev => prev.map(r => r.id === restaurantId ? { ...r, settings } : r));
  };

  const handleFeatureSettingUpdated = useCallback((restaurantId: string, key: string, value: boolean) => {
    setRestaurants(prev => {
      const updated = prev.map(restaurant => {
        if (restaurant.id !== restaurantId) return restaurant;
        return {
          ...restaurant,
          ...(key === 'kitchenEnabled' ? { kitchenEnabled: value } : {}),
          settings: {
            ...(restaurant.settings || {}),
            features: {
              ...(restaurant.settings?.features || {}),
              [key]: value,
            },
          },
        };
      });
      persistCache(cacheKey('qs_cache_restaurants'), updated);
      return updated;
    });
  }, []);

  const completeFirstTimeSetup = async (values: FirstTimeSetupValues) => {
    if (!currentUser?.restaurantId || !activeVendorRes) {
      throw new Error('Your restaurant could not be found. Please log in again.');
    }

    let logoUrl = activeVendorRes.logo || '';
    if (values.logoFile) {
      const formData = new FormData();
      formData.append('file', values.logoFile);
      formData.append('filename', `restaurant-${currentUser.restaurantId}-logo-${values.logoFile.name}`);

      const uploadResponse = await fetch('/api/upload', { method: 'POST', body: formData });
      const uploadData = await uploadResponse.json().catch(() => ({}));
      if (!uploadResponse.ok || !uploadData.url) {
        throw new Error(uploadData.error || 'Logo upload failed. Please try again.');
      }
      logoUrl = uploadData.url;
    }

    const settings = {
      ...(activeVendorRes.settings || {}),
      onboardingRequired: false,
      receipt: {
        ...(activeVendorRes.settings?.receipt || {}),
        businessName: values.businessName,
        businessAddressLine1: values.businessAddressLine1,
        businessAddressLine2: values.businessAddressLine2,
        businessCity: values.businessCity,
        businessState: values.businessState,
        businessCountry: values.businessCountry,
        businessPhone: values.businessPhone,
      },
    };

    const { error } = await supabase
      .from('restaurants')
      .update({ name: values.businessName, ...(values.logoFile ? { logo: logoUrl } : {}), settings })
      .eq('id', currentUser.restaurantId);

    if (error) {
      throw new Error(`Business setup could not be saved: ${error.message}`);
    }

    localStorage.setItem(`qs_settings_${currentUser.restaurantId}`, JSON.stringify(settings));
    localStorage.setItem(`receipt_config_${currentUser.restaurantId}`, JSON.stringify(settings.receipt));
    setRestaurants(prev => {
      const updated = prev.map(restaurant => restaurant.id === currentUser.restaurantId
        ? { ...restaurant, name: values.businessName, logo: logoUrl, settings }
        : restaurant);
      persistCache(cacheKey('qs_cache_restaurants'), updated);
      return updated;
    });
    setShowTemporaryFirstTimeSetup(false);
    toast('Your store is ready!', 'success');
  };

  const saveKitchenDivisions = async (
    restaurantId: string,
    divisions: KitchenDepartment[],
    renamedDepartment?: { oldName: string; newName: string },
  ): Promise<boolean> => {
    const { error: rpcError } = await supabase.rpc('save_kds_departments', {
      p_restaurant_id: restaurantId,
      p_divisions: divisions,
      p_old_name: renamedDepartment?.oldName || null,
      p_new_name: renamedDepartment?.newName || null,
    });
    let error = rpcError;

    // Backward-compatible rollout path until the RPC migration is installed.
    if (rpcError) {
      const fallback = await supabase
        .from('restaurants')
        .update({ kitchen_divisions: divisions })
        .eq('id', restaurantId);
      error = fallback.error;
      if (!error && renamedDepartment) {
        const { data: kitchenUsers, error: usersError } = await supabase
          .from('users')
          .select('id,kitchen_categories')
          .eq('restaurant_id', restaurantId)
          .eq('role', 'KITCHEN');
        if (usersError) error = usersError;
        for (const kitchenUser of kitchenUsers || []) {
          if (!Array.isArray(kitchenUser.kitchen_categories) || !kitchenUser.kitchen_categories.includes(renamedDepartment.oldName)) continue;
          const updateResult = await supabase
            .from('users')
            .update({
              kitchen_categories: kitchenUser.kitchen_categories.map((name: string) => (
                name === renamedDepartment.oldName ? renamedDepartment.newName : name
              )),
            })
            .eq('id', kitchenUser.id);
          if (updateResult.error) {
            error = updateResult.error;
            break;
          }
        }
      }
    }
    
    if (error) {
      console.warn('Failed to save kitchen divisions:', error.message);
      return false;
    }
    
    localStorage.setItem(`qs_kitchen_divisions_${restaurantId}`, JSON.stringify(divisions));
    setRestaurants(prev => {
      const updated = prev.map(r => r.id === restaurantId ? { ...r, kitchenDivisions: divisions } : r);
      persistCache(cacheKey('qs_cache_restaurants'), updated);
      return updated;
    });
    return true;
  };

  if (isLoading) {
    return <QuickServeLoader />;
  }

  const showMarketing = () => {
    window.history.pushState({}, '', HOME_PATH);
    setView('MARKETING');
    window.setTimeout(() => window.scrollTo({ top: 0, behavior: 'smooth' }), 0);
  };

  const showMarketingSection = (sectionId: string) => {
    window.history.pushState({}, '', `${HOME_PATH}#${sectionId}`);
    setView('MARKETING');
    window.setTimeout(() => {
      document.getElementById(sectionId)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }, 50);
  };

  const showShop = () => {
    window.history.pushState({}, '', SHOP_PATH);
    setView('QS_SHOP');
    window.setTimeout(() => window.scrollTo({ top: 0, behavior: 'smooth' }), 0);
  };

  const showHelp = () => {
    window.history.pushState({}, '', HELP_PATH);
    setView('HELP');
    window.setTimeout(() => window.scrollTo({ top: 0, behavior: 'smooth' }), 0);
  };

  const showCompany = () => {
    window.history.pushState({}, '', COMPANY_PATH);
    setView('COMPANY');
    window.setTimeout(() => window.scrollTo({ top: 0, behavior: 'smooth' }), 0);
  };

  const showPublicComparePlans = () => {
    setComparePlansOrigin('PUBLIC');
    setView('COMPARE_PLANS');
  };

  const showPosComparePlans = () => {
    setComparePlansOrigin('POS_BILLING');
    setView('COMPARE_PLANS');
  };

  const returnFromComparePlans = () => {
    if (comparePlansOrigin === 'POS_BILLING' && currentUser) {
      localStorage.setItem('qs_wallet_billing_subtab', 'BILLING');
      setOpenBillingInPOS(true);
      setView('APP');
      return;
    }
    setView('MARKETING');
  };

  if (view === 'COMPARE_PLANS' && comparePlansOrigin === 'PUBLIC') {
    return <ComparePlansPage onBack={returnFromComparePlans} onGetStarted={() => setView('REGISTER')} />;
  }

  if (view === 'MARKETING') {
    return <MarketingPage onGetStarted={() => setView('REGISTER')} onLogin={() => setView('LOGIN')} onCompany={showCompany} onComparePlans={showPublicComparePlans} onShop={showShop} onHelp={showHelp} isDarkMode={isDarkMode} onToggleDark={() => setIsDarkMode(!isDarkMode)} />;
  }

  if (view === 'COMPANY') {
    return <CompanyPage onBack={showMarketing} onHomeSection={showMarketingSection} onShop={showShop} onHelp={showHelp} onGetStarted={() => setView('REGISTER')} onLogin={() => setView('LOGIN')} isDarkMode={isDarkMode} onToggleDark={() => setIsDarkMode(!isDarkMode)} />;
  }

  if (view === 'HELP') {
    return <HelpTutorialPage onHome={showMarketing} onHomeSection={showMarketingSection} onShop={showShop} onCompany={showCompany} onLogin={() => setView('LOGIN')} isDarkMode={isDarkMode} onToggleDark={() => setIsDarkMode(!isDarkMode)} />;
  }

  if (view === 'QS_SHOP') {
    return <QuickServeShopPage onBack={showMarketing} isDarkMode={isDarkMode} onToggleDark={() => setIsDarkMode(!isDarkMode)} />;
  }

  const networkMeta = (() => {
    if (!connectivityStatus.isOnline || connectivityStatus.quality === 'offline') {
      return {
        label: 'Offline',
        title: 'Offline - no confirmed app connection',
        color: 'text-red-600 dark:text-red-400',
        bars: 3,
        mutedBars: false,
      };
    }
    if (connectivityStatus.quality === 'good') {
      return {
        label: 'Good',
        title: `Good connection${connectivityStatus.latencyMs != null ? ` - ${connectivityStatus.latencyMs}ms` : ''}`,
        color: 'text-green-600 dark:text-green-400',
        bars: 3,
        mutedBars: true,
      };
    }
    if (connectivityStatus.quality === 'slow') {
      return {
        label: 'Slow',
        title: `Slow connection${connectivityStatus.latencyMs != null ? ` - ${connectivityStatus.latencyMs}ms` : ''}`,
        color: 'text-yellow-600 dark:text-yellow-400',
        bars: 2,
        mutedBars: true,
      };
    }
    return {
      label: 'Weak',
      title: 'Almost offline - connection checks are failing or very slow',
      color: 'text-red-600 dark:text-red-400',
      bars: 1,
      mutedBars: true,
    };
  })();

  const batteryMeta = batteryStatus ? (() => {
    const percent = Math.max(0, Math.min(100, Math.round(batteryStatus.level * 100)));
    if (batteryStatus.charging) {
      return {
        percent,
        label: `Charging ${percent}%`,
        color: 'text-green-600 dark:text-green-400',
      };
    }
    if (percent <= 20) {
      return {
        percent,
        label: `Battery low ${percent}%`,
        color: 'text-red-600 dark:text-red-400',
      };
    }
    if (percent <= 40) {
      return {
        percent,
        label: `Battery ${percent}%`,
        color: 'text-yellow-600 dark:text-yellow-400',
      };
    }
    return {
      percent,
      label: `Battery ${percent}%`,
      color: 'text-green-600 dark:text-green-400',
    };
  })() : null;

  if (view === 'BACK_OFFICE' && !isOnline) {
    return (
      <div className="min-h-screen bg-gray-50 dark:bg-gray-900 flex items-center justify-center p-4">
        <div className="fixed inset-0 bg-gray-950/30 backdrop-blur-sm" />
        <div className="relative z-10 w-full max-w-sm rounded-2xl border border-red-200 bg-white/95 p-6 text-center shadow-2xl dark:border-red-900/50 dark:bg-gray-900/95">
          <div className="mx-auto mb-4 flex h-12 w-12 items-center justify-center rounded-full bg-red-50 text-red-500 dark:bg-red-900/30 dark:text-red-300">
            <AlertCircle size={24} />
          </div>
          <h2 className="text-lg font-black uppercase tracking-tight text-gray-900 dark:text-white">You're offline</h2>
          <p className="mt-2 text-sm font-semibold text-gray-600 dark:text-gray-300">Back Office needs an internet connection.</p>
          {currentRole === 'HR' ? (
            <button
              onClick={handleLogoutAttempt}
              className="mt-5 flex w-full items-center justify-center gap-2 rounded-xl bg-[#374151] px-4 py-3 text-xs font-black uppercase tracking-widest text-white transition-all hover:bg-[#2f3847]"
            >
              <LogOut size={16} />
              Logout
            </button>
          ) : (
            <button
              onClick={() => setView('APP')}
              className="mt-5 flex w-full items-center justify-center gap-2 rounded-xl bg-[#374151] px-4 py-3 text-xs font-black uppercase tracking-widest text-white transition-all hover:bg-[#2f3847]"
            >
              <ShoppingBag size={16} />
              Back to POS
            </button>
          )}
        </div>
      </div>
    );
  }

  if (view === 'REGISTER') {
    return <RegisterPage onBack={() => setView('MARKETING')} onLoginClick={() => setView('LOGIN')} onComparePlans={showPublicComparePlans} onRegisterSuccess={() => {
      toast('Registration successful! You can now log in.', 'success');
      setView('LOGIN');
    }} />;
  }

  if (view === 'LOGIN') {
    return <LoginPage onLogin={handleLogin} onBack={() => setView('MARKETING')} onRegister={() => setView('REGISTER')} />;
  }

  const handleBrandClick = () => {
    if (currentUser) {
      setView(currentUser.role === 'ADMIN' || isBackOfficeOnlyRole(currentUser.role) ? 'BACK_OFFICE' : 'APP');
      return;
    }
    setView('MARKETING');
  };

  const handleNavigateBackOffice = () => {
    if (isMobilePhoneDevice()) {
      toast(BACK_OFFICE_DEVICE_MESSAGE, 'warning');
      return;
    }
    setView('BACK_OFFICE');
  };

  const CURRENCY_MAP: Record<string, string> = { MYR: 'RM', USD: '$', EUR: '€', GBP: '£', SGD: 'S$', JPY: '¥', KRW: '₩', INR: '₹', AUD: 'A$', CNY: '¥', TWD: 'NT$', BND: 'B$' };
  const backOfficeCurrencyCode = activeVendorRes?.settings?.currency
    || (activeVendorRes ? localStorage.getItem(`ux_currency_${activeVendorRes.id}`) : null)
    || 'MYR';
  const backOfficeCurrencySymbol = CURRENCY_MAP[backOfficeCurrencyCode] || 'RM';
  const shouldKeepBackOfficeMounted = (hasOpenedBackOffice || view === 'BACK_OFFICE')
    && (currentRole === 'VENDOR' || currentRole === 'HR')
    && Boolean(activeVendorRes);

  return (
    <>
      {shouldKeepBackOfficeMounted && activeVendorRes && (
        <div className={view === 'BACK_OFFICE' ? 'block' : 'hidden'} aria-hidden={view !== 'BACK_OFFICE'}>
          <BackOfficePage
            restaurant={activeVendorRes}
            orders={backOfficeLiveOrders}
            currencySymbol={backOfficeCurrencySymbol}
            isActive={view === 'BACK_OFFICE'}
            onFetchAllFilteredOrders={onFetchAllFilteredOrders}
            onFetchBackOfficeOrders={onFetchBackOfficeOrders}
            onFetchBackOfficeSummary={onFetchBackOfficeSummary}
            onFetchBackOfficeComparison={onFetchBackOfficeComparison}
            onFetchOrderChanges={onFetchBackOfficeOrderChanges}
            userRole={currentRole}
            onBack={currentRole === 'HR' ? undefined : () => setView('APP')}
            onAddMenuItem={handleAddMenuItem}
            onUpdateMenu={handleUpdateMenuItem}
            onPermanentDeleteMenuItem={handleDeleteMenuItem}
            subscription={currentUser?.restaurantId ? (vendorSubscriptions[currentUser.restaurantId] ?? null) : null}
            isDarkMode={isDarkMode}
            onToggleTheme={() => setIsDarkMode(!isDarkMode)}
            onLogout={handleLogout}
            networkMeta={networkMeta}
            batteryMeta={batteryMeta}
            batteryCharging={batteryStatus?.charging ?? false}
            unreadMailCount={unreadMailCount}
            onOpenMail={currentRole === 'HR' ? undefined : () => { setView('APP'); fetchAnnouncements(); setOpenMailInPOS(true); }}
            onDownloadSalesReport={salesReportDownloader || undefined}
            onSaveKitchenDivisions={(divisions) => saveKitchenDivisions(activeVendorRes.id, divisions)}
          />
        </div>
      )}
      <div className={`${view === 'BACK_OFFICE' ? 'hidden ' : ''}flex flex-col overflow-hidden bg-gray-50 dark:bg-gray-900 transition-colors`} style={{ height: 'var(--app-height, 100dvh)' }}>
      {currentRole !== 'ORDER_TAKER' && currentRole !== 'KITCHEN' && (
      <header className="sticky top-0 z-50 bg-white dark:bg-gray-800 border-b dark:border-gray-700 h-11 sm:h-12 flex items-center justify-between px-3 sm:px-6 lg:px-8 shadow-sm">
        <div className="flex min-w-0 items-center gap-2 sm:gap-4">
          {currentRole === 'ADMIN' && (
            <button
              type="button"
              aria-label="Open admin menu"
              aria-controls="admin-sidebar"
              aria-expanded={adminMenuOpen}
              onClick={() => setAdminMenuOpen(open => !open)}
              className="inline-flex shrink-0 items-center justify-center rounded-lg p-2 text-gray-500 hover:bg-gray-100 focus-visible:outline-orange-500 dark:text-gray-400 dark:hover:bg-gray-700 lg:hidden"
            >
              <Menu size={20} />
            </button>
          )}
          {view === 'COMPARE_PLANS' && (
            <button
              type="button"
              onClick={returnFromComparePlans}
              className="inline-flex shrink-0 items-center gap-1 text-[10px] font-black uppercase tracking-wider text-gray-500 transition-colors hover:text-orange-500 dark:text-gray-300 dark:hover:text-orange-400 sm:text-xs"
            >
              <ChevronLeft size={17} />
              <span className="hidden sm:inline">Wallet & Billing</span>
              <span className="sm:hidden">Back</span>
            </button>
          )}
          {view !== 'COMPARE_PLANS' && (
            <button type="button" className="flex min-w-0 items-center" onClick={handleBrandClick} title="QuickServe POS">
              <img
                src={isDarkMode ? "/LOGO/9-dark.png" : "/LOGO/9.png"}
                alt="QuickServe"
                className="h-7 w-auto sm:h-8"
                onError={(e) => {
                  e.currentTarget.onerror = null;
                  e.currentTarget.src = `data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="150" height="40"><text x="0" y="28" font-family="Arial,sans-serif" font-size="24" font-weight="900" fill="%23f97316">QuickServe</text></svg>')}`;
                }}
              />
            </button>
          )}
        </div>
        <div className="flex items-center gap-1.5 sm:gap-3">
          {/* Shift button — rectangular, before mail. Only if shiftEnabled feature is on */}
          {currentUser?.restaurantId && (currentRole === 'VENDOR' || currentRole === 'CASHIER') && (() => {
            const shiftOn = isShiftFeatureEnabledForRestaurant(currentUser!.restaurantId);
            if (!shiftOn) return null;
            return (
              <button
                onClick={() => setShowShiftModal(true)}
                className={`flex h-8 items-center gap-1.5 sm:gap-2 rounded-full border px-2.5 sm:px-3 text-[10px] sm:text-xs font-black shadow-sm transition-all ${
                  activeShift
                    ? 'border-green-300 bg-green-100 text-green-800 hover:bg-green-200 dark:border-green-600 dark:bg-green-900/50 dark:text-green-200 dark:hover:bg-green-900/70'
                    : 'border-red-300 bg-red-100 text-red-800 hover:bg-red-200 dark:border-red-600 dark:bg-red-900/50 dark:text-red-200 dark:hover:bg-red-900/70'
                }`}
                title={activeShift ? 'Shift Active — Click to close' : 'Shift required before payment'}
              >
                <Clock size={13} />
                <span className="sm:hidden">SHIFT</span>
                <span className="hidden sm:inline">{activeShift ? 'SHIFT ON' : 'SHIFT OFF'}</span>
                {activeShift && (
                  <span className="w-2 h-2 rounded-full bg-green-500 animate-pulse" />
                )}
              </button>
            );
          })()}
          {currentUser?.restaurantId && (currentRole === 'VENDOR' || currentRole === 'CASHIER') && (
            <div className="flex h-8 items-center gap-1 rounded-full bg-gray-100/80 px-1.5 dark:bg-gray-700/70">
              <div
                className={`flex h-6 w-7 items-center justify-center rounded-full transition-colors ${networkMeta.color}`}
                title={networkMeta.title}
                aria-label={`Network ${networkMeta.label}`}
              >
                <div className="flex h-[18px] w-[18px] items-end justify-center gap-0.5 pb-0.5" aria-hidden="true">
                  {[1, 2, 3].map((bar) => (
                    <span
                      key={bar}
                      className={`w-1 rounded-full transition-colors ${
                        bar <= networkMeta.bars || !networkMeta.mutedBars
                          ? 'bg-current'
                          : 'bg-gray-300/80 dark:bg-gray-500/80'
                      }`}
                      style={{ height: `${bar * 4}px` }}
                    />
                  ))}
                </div>
              </div>
              {batteryMeta && (
                <div
                  className={`flex h-6 w-7 items-center justify-center rounded-full transition-colors ${batteryMeta.color}`}
                  title={batteryMeta.label}
                  aria-label={batteryMeta.label}
                >
                  <div className="flex h-[18px] w-[18px] items-center justify-center" aria-hidden="true">
                    <div className="relative h-3 w-5 rounded-[3px] border-2 border-current p-0.5">
                      <span
                        className="block h-full rounded-[1px] bg-current transition-all"
                        style={{ width: batteryMeta.percent > 0 ? `${Math.max(batteryMeta.percent, 8)}%` : '0%' }}
                      />
                      {batteryStatus?.charging && (
                        <span className="absolute inset-0 flex items-center justify-center text-[7px] font-black leading-none text-white">
                          +
                        </span>
                      )}
                    </div>
                    <span className="h-1.5 w-0.5 shrink-0 rounded-r bg-current" />
                  </div>
                </div>
              )}
              <button
                onClick={() => { setView('APP'); fetchAnnouncements(); setOpenMailInPOS(true); }}
                className="relative flex h-6 w-7 items-center justify-center rounded-full text-gray-700 transition-colors hover:bg-white dark:text-white dark:hover:bg-gray-600"
                title="Mail"
              >
                <Mail size={16} />
                {unreadMailCount > 0 && (
                  <span className="absolute -top-1 -right-1 bg-red-500 text-white text-[9px] font-black w-4 h-4 rounded-full flex items-center justify-center">{unreadMailCount}</span>
                )}
              </button>
            </div>
          )}
          {/* Theme toggle switch */}
          <button
            onClick={() => setIsDarkMode(!isDarkMode)}
            title={isDarkMode ? 'Switch to light mode' : 'Switch to dark mode'}
            style={isDarkMode ? {
              backgroundColor: '#2D3F55',
              border: '1px solid rgba(255, 255, 255, 0.1)',
              boxShadow: 'inset 0 1px 3px rgba(0,0,0,0.4)',
            } : {
              backgroundColor: '#F5D9B8',
              border: '1px solid rgba(0, 0, 0, 0.08)',
              boxShadow: 'inset 0 1px 3px rgba(0,0,0,0.08)',
            }}
            className="relative flex h-8 w-14 shrink-0 items-center rounded-full transition-all duration-300 focus:outline-none"
          >
            <span
              style={isDarkMode
                ? { background: 'linear-gradient(135deg, #6366f1 0%, #3730a3 100%)', boxShadow: '0 0 10px rgba(99, 102, 241, 0.4)' }
                : { background: 'linear-gradient(135deg, #fbbf24 0%, #f97316 100%)', boxShadow: '0 0 10px rgba(249, 115, 22, 0.3)' }
              }
              className={`absolute left-1 flex h-6 w-6 items-center justify-center rounded-full transition-all duration-300 ${
                isDarkMode ? 'translate-x-6' : 'translate-x-0'
              }`}
            >
              {isDarkMode
                ? <Moon size={13} className="text-yellow-100" />
                : <Sun size={13} className="text-white" />}
            </span>
            <Sun size={12} className={`absolute left-2 transition-opacity duration-300 text-orange-400 ${isDarkMode ? 'opacity-40' : 'opacity-0'}`} />
            <Moon size={12} className={`absolute right-2 transition-opacity duration-300 text-indigo-400 ${isDarkMode ? 'opacity-0' : 'opacity-40'}`} />
          </button>
          {currentUser && (
            <div className="flex items-center gap-1.5 sm:gap-3">
              <div className="text-right hidden sm:block">
                <p className="text-[9px] text-gray-400 font-bold uppercase leading-tight">{currentUser.role}</p>
                <p className="text-[11px] font-black dark:text-white leading-tight">{activeVendorRes?.name || currentUser.username}</p>
              </div>
              {isOnline && (
                <button onClick={handleLogoutAttempt} className="p-1.5 sm:p-2 rounded-full hover:bg-gray-100 dark:hover:bg-gray-700 dark:text-white shrink-0"><LogOut size={16} className="sm:w-[18px] sm:h-[18px]" /></button>
              )}
            </div>
          )}
        </div>
      </header>
      )}
      {/* Renewal reminder banner for vendors/cashiers */}
      {view !== 'COMPARE_PLANS' && currentUser?.restaurantId && (currentRole === 'VENDOR' || currentRole === 'CASHIER') && (() => {
        const sub = vendorSubscriptions[currentUser!.restaurantId] || null;
        if (!sub) return null;
        return (
          <RenewalBanner
            subscription={sub}
            onRenewClick={() => { setView('APP'); setOpenBillingInPOS(true); }}
          />
        );
      })()}
      <main className="flex-1 min-h-0 overflow-hidden flex flex-col">
        {view === 'COMPARE_PLANS' && (
          <ComparePlansPage onBack={returnFromComparePlans} embeddedInPos />
        )}
        {/* Global Error Display */}
        {globalError && (
          <div className="fixed top-20 left-0 right-0 z-[999999] max-w-2xl mx-auto">
            <div className="bg-red-50 border-2 border-red-500 rounded-lg p-4 m-4 text-red-800">
              <div className="flex items-start justify-between gap-4">
                <div>
                  <p className="font-black text-sm mb-1">❌ RUNTIME ERROR</p>
                  <p className="text-xs font-bold mb-2">{globalError.message}</p>
                  {globalError.stack && (
                    <pre className="text-xs bg-red-100 p-2 rounded overflow-auto max-h-32 font-mono mb-2">
                      {globalError.stack}
                    </pre>
                  )}
                </div>
                <button
                  onClick={() => setGlobalError(null)}
                  className="text-red-600 hover:text-red-800 font-bold text-lg flex-shrink-0"
                >
                  ✕
                </button>
              </div>
            </div>
          </div>
        )}
        
        {view === 'ONLINE_SHOP' && onlineShopSlug && <OnlineShopPage slug={onlineShopSlug} />}
        {view !== 'ONLINE_SHOP' && currentRole === 'CUSTOMER' && (() => {
          const filteredRestaurants = sessionRestaurantId
            ? restaurants.filter(r => r.id === sessionRestaurantId && r.isOnline === true)
            : sessionRestaurantSlug
              ? restaurants.filter(r => r.slug === sessionRestaurantSlug && r.isOnline === true)
              : restaurants.filter(r => r.location === sessionLocation && r.isOnline === true);
          const isSingle = !!(sessionRestaurantId || sessionRestaurantSlug);
          const singleRes = isSingle ? filteredRestaurants[0] : null;
          const derivedLocationName = sessionLocation
            || singleRes?.settings?.qrLocationLabel
            || singleRes?.name
            || undefined;
          return <CustomerView
            restaurants={filteredRestaurants}
            orders={orders}
            cart={cart}
            onAddToCart={addToCart}
            onRemoveFromCart={removeFromCart}
            onPlaceOrder={placeOrder}
            locationName={derivedLocationName}
            tableNo={sessionTable || undefined}
            areaType={isSingle ? 'SINGLE' : 'MULTI'}
            allRestaurants={restaurants}
            isOnline={isOnline}
          />;
        })()}
        
        {currentRole === 'CASHIER' && view === 'APP' && (
          currentUser && restaurants.find(r => r.id === currentUser.restaurantId) ? (
            <PosOnlyView 
              restaurant={restaurants.find(r => r.id === currentUser.restaurantId)!}
              orders={orders.filter(o => {
                if (o.restaurantId !== currentUser?.restaurantId) return false;
                const oneDayAgo = Date.now() - (24 * 60 * 60 * 1000);
                return o.timestamp > oneDayAgo;
              })}
              onUpdateOrder={updateOrderForPos}
              onPlaceOrder={placePosOrder}
              onUpdateMenu={handleUpdateMenuItem}
              onAddMenuItem={handleAddMenuItem}
              onPermanentDeleteMenuItem={handleDeleteMenuItem}
              onFetchPaginatedOrders={onFetchPaginatedOrders}
              onFetchAllFilteredOrders={onFetchAllFilteredOrders}
              isOnline={isOnline}
              pendingOfflineOrdersCount={pendingOfflineOrdersCount}
              userId={currentUser.id}
              cashierName={currentUser?.username}
              subscription={currentUser?.restaurantId ? (vendorSubscriptions[currentUser.restaurantId] || null) : null}
              onSubscriptionUpdated={async () => { await Promise.all([fetchSubscriptions(), fetchRestaurants()]); }}
              onFeatureSettingUpdated={handleFeatureSettingUpdated}
              announcements={announcements}
              announcementsLoading={announcementsLoading}
              onMarkAnnouncementRead={markAnnouncementRead}
              onMarkAllAnnouncementsRead={markAllAnnouncementsRead}
              onClearAnnouncements={clearAnnouncements}
              onDeleteAnnouncement={deleteAnnouncement}
              unreadMailCount={unreadMailCount}
              openMailTab={openMailInPOS}
              onMailTabOpened={() => setOpenMailInPOS(false)}
              openBillingTab={openBillingInPOS}
              onBillingTabOpened={() => setOpenBillingInPOS(false)}
              onUpdateOrderItems={updateOrderItems}
              onComparePlans={showPosComparePlans}
              activeShift={activeShift}
              onOpenShiftModal={() => setShowShiftModal(true)}
            />
          ) : (
            <div className="h-full flex flex-col items-center justify-center p-12">
              <Loader2 className="w-10 h-10 text-orange-500 animate-spin mb-4" />
              <p className="text-gray-500 font-black uppercase tracking-widest text-[10px]">Loading POS...</p>
            </div>
          )
        )}

        {currentRole === 'VENDOR' && view === 'APP' && (
          activeVendorRes ? (
              <PosOnlyView
                key={`${activeVendorRes.id}-${activeVendorRes.settings?.onboardingRequired === true ? 'setup' : 'ready'}`}
                restaurant={activeVendorRes}
                orders={orders.filter(o => {
                  if (o.restaurantId !== currentUser?.restaurantId) return false;
                  const oneDayAgo = Date.now() - (24 * 60 * 60 * 1000);
                  return o.timestamp > oneDayAgo;
                })}
                onUpdateOrder={updateOrderForPos}
                onPlaceOrder={placePosOrder}
                onUpdateMenu={handleUpdateMenuItem}
                onAddMenuItem={handleAddMenuItem}
                onPermanentDeleteMenuItem={handleDeleteMenuItem}
                onFetchPaginatedOrders={onFetchPaginatedOrders}
                onFetchAllFilteredOrders={onFetchAllFilteredOrders}
                isOnline={isOnline}
                pendingOfflineOrdersCount={pendingOfflineOrdersCount}
                userId={currentUser!.id}
                cashierName={currentUser?.username}
                onKitchenUpdateOrder={updateOrderStatus}
                onToggleOnline={() => toggleVendorOnline(activeVendorRes.id, activeVendorRes.isOnline ?? true)}
                userRole="VENDOR"
                onSaveKitchenDivisions={(divisions, renamedDepartment) => saveKitchenDivisions(activeVendorRes.id, divisions, renamedDepartment)}
                subscription={vendorSubscriptions[activeVendorRes.id] || null}
                onSubscriptionUpdated={async () => { await Promise.all([fetchSubscriptions(), fetchRestaurants()]); }}
                onFeatureSettingUpdated={handleFeatureSettingUpdated}
                onNavigateBackOffice={handleNavigateBackOffice}
                announcements={announcements}
                announcementsLoading={announcementsLoading}
                onMarkAnnouncementRead={markAnnouncementRead}
                onMarkAllAnnouncementsRead={markAllAnnouncementsRead}
                onClearAnnouncements={clearAnnouncements}
                onDeleteAnnouncement={deleteAnnouncement}
                unreadMailCount={unreadMailCount}
                openMailTab={openMailInPOS}
                onMailTabOpened={() => setOpenMailInPOS(false)}
                openBillingTab={openBillingInPOS}
                onBillingTabOpened={() => setOpenBillingInPOS(false)}
                onUpdateOrderItems={updateOrderItems}
                onComparePlans={showPosComparePlans}
                activeShift={activeShift}
                onOpenShiftModal={() => setShowShiftModal(true)}
                onRegisterSalesReportDownloader={registerSalesReportDownloader}
              />
          ) : (
            <div className="h-full flex flex-col items-center justify-center p-12">
              <Loader2 className="w-10 h-10 text-orange-500 animate-spin mb-4" />
              <p className="text-gray-500 font-black uppercase tracking-widest text-[10px]">Loading POS...</p>
            </div>
          )
        )}

        {currentRole === 'KITCHEN' && view === 'APP' && (
          activeVendorRes ? (
              <KitchenDisplayPage
                restaurant={activeVendorRes}
                orders={orders.filter(o => {
                  if (o.restaurantId !== currentUser?.restaurantId) return false;
                  const oneDayAgo = Date.now() - (24 * 60 * 60 * 1000);
                  return o.timestamp > oneDayAgo;
                })}
                isOnline={isOnline}
                onUpdateOrder={updateOrderStatus}
                lastSyncTime={lastSyncTime}
                userKitchenCategories={currentUser?.kitchenCategories}
                kitchenUserName={currentUser?.username}
                kitchenUserId={currentUser?.id}
                subscription={vendorSubscriptions[activeVendorRes.id] || null}
                onUpdateOrderItems={updateOrderItems}
                onLogout={handleLogout}
                networkMeta={networkMeta}
                batteryMeta={batteryMeta}
                batteryCharging={batteryStatus?.charging ?? false}
                announcements={announcements}
                announcementsLoading={announcementsLoading}
                unreadMailCount={unreadMailCount}
                onRefreshMail={() => fetchAnnouncements(currentUser?.restaurantId, true)}
                onMarkAnnouncementRead={markAnnouncementRead}
                onMarkAllAnnouncementsRead={markAllAnnouncementsRead}
                onClearAnnouncements={clearAnnouncements}
                onDeleteAnnouncement={deleteAnnouncement}
                isDarkMode={isDarkMode}
                onToggleTheme={() => setIsDarkMode(!isDarkMode)}
              />
          ) : (
            <div className="h-full flex flex-col items-center justify-center p-12">
              <Loader2 className="w-10 h-10 text-orange-500 animate-spin mb-4" />
              <p className="text-gray-500 font-black uppercase tracking-widest text-[10px]">Loading Kitchen...</p>
            </div>
          )
        )}
        
        {currentRole === 'ORDER_TAKER' && view === 'APP' && (
          activeVendorRes ? (
            <TableSideOrderPage
              restaurant={activeVendorRes}
              orders={orders.filter(o => {
                if (o.restaurantId !== currentUser?.restaurantId) return false;
                const oneDayAgo = Date.now() - (24 * 60 * 60 * 1000);
                return o.timestamp > oneDayAgo;
              })}
              cashierName={currentUser?.username}
              onLogout={handleLogout}
              onPlaceOrder={placeTablesideOrder}
              onUpdateOrderItems={updateOrderItems}
              onUpdateOrderStatus={updateOrderStatus}
              networkMeta={networkMeta}
              batteryMeta={batteryMeta}
              batteryCharging={batteryStatus?.charging ?? false}
              isDarkMode={isDarkMode}
              onToggleTheme={() => setIsDarkMode(!isDarkMode)}
            />
          ) : (
            <div className="h-full flex flex-col items-center justify-center p-12">
              <Loader2 className="w-10 h-10 text-orange-500 animate-spin mb-4" />
              <p className="text-gray-500 font-black uppercase tracking-widest text-[10px]">Loading Tableside...</p>
            </div>
          )
        )}

        {currentRole === 'ADMIN' && (
          <AdminView 
            isMobileMenuOpen={adminMenuOpen}
            onMobileMenuOpenChange={setAdminMenuOpen}
            users={allUsers}
            vendors={allUsers.filter(u => u.role === 'VENDOR')} 
            restaurants={restaurants} 
            locations={locations} 
            onAddVendor={handleAddVendor} 
            onUpdateVendor={handleUpdateVendor} 
            onImpersonateVendor={handleLogin} 
            onAddLocation={handleAddLocation} 
            onUpdateLocation={handleUpdateLocation} 
            onDeleteLocation={handleDeleteLocation} 
            onToggleOnline={toggleVendorOnline} 
            onDeleteVendor={handleDeleteVendor}
            onCopyMenuItems={handleCopyMenuItems}
            onRemoveVendorFromHub={(rid) => supabase.from('restaurants').update({ location_name: null }).eq('id', rid).then(() => fetchRestaurants())} 
            onFetchPaginatedOrders={onFetchPaginatedOrders}
            onFetchAllFilteredOrders={onFetchAllFilteredOrders}
            onFetchStats={onFetchStats}
            onFetchDashboardAnalytics={onFetchAdminDashboardAnalytics}
          />
        )}
      </main>

      {currentUser?.role === 'VENDOR' && activeVendorRes && (activeVendorRes.settings?.onboardingRequired === true || showTemporaryFirstTimeSetup) && (
        <FirstTimeSetupPage
          initialBusinessName={activeVendorRes.name}
          initialValues={{
            businessName: activeVendorRes.settings?.receipt?.businessName || activeVendorRes.name,
            businessAddressLine1: activeVendorRes.settings?.receipt?.businessAddressLine1 || '',
            businessAddressLine2: activeVendorRes.settings?.receipt?.businessAddressLine2 || '',
            businessCity: activeVendorRes.settings?.receipt?.businessCity || '',
            businessState: activeVendorRes.settings?.receipt?.businessState || '',
            businessCountry: activeVendorRes.settings?.receipt?.businessCountry || 'Malaysia',
            businessPhone: activeVendorRes.settings?.receipt?.businessPhone || '',
          }}
          onComplete={completeFirstTimeSetup}
          onClose={activeVendorRes.settings?.onboardingRequired === true ? undefined : () => setShowTemporaryFirstTimeSetup(false)}
        />
      )}

      {/* Logout Confirmation Popup — Active shift warning */}
      {showLogoutConfirm && (
        <div className="fixed inset-0 z-[9999] bg-black/50 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="bg-white dark:bg-gray-800 rounded-2xl shadow-2xl max-w-md w-full p-6 border border-gray-200 dark:border-gray-700">
            <div className="flex items-center gap-3 mb-4">
              <div className="w-12 h-12 rounded-xl bg-red-100 dark:bg-red-900/30 flex items-center justify-center">
                <LogOut size={24} className="text-red-600 dark:text-red-400" />
              </div>
              <div>
                <h3 className="text-lg font-black text-gray-900 dark:text-white">Shift Still Active</h3>
                <p className="text-xs text-gray-400 dark:text-gray-500">Your sales won't be reconciled</p>
              </div>
            </div>
            <p className="text-sm text-gray-600 dark:text-gray-400 mb-6 leading-relaxed">
              You still have an <strong>active shift</strong> open. Logging out without closing your shift means your sales data won't be reconciled. Are you sure you want to logout?
            </p>
            <div className="flex gap-3">
              <button
                onClick={() => setShowLogoutConfirm(false)}
                className="flex-1 py-3 rounded-xl text-sm font-bold bg-gray-100 dark:bg-gray-700 text-gray-700 dark:text-gray-300 hover:bg-gray-200 dark:hover:bg-gray-600 transition-all"
              >
                Cancel
              </button>
              <button
                onClick={() => { setShowLogoutConfirm(false); setShowShiftModal(true); }}
                className="flex-1 py-3 rounded-xl text-sm font-bold bg-amber-500 text-white hover:bg-amber-600 transition-all"
              >
                Close Shift
              </button>
              <button
                onClick={handleLogout}
                className="flex-1 py-3 rounded-xl text-sm font-bold bg-red-500 text-white hover:bg-red-600 transition-all"
              >
                Logout Anyway
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Own Shift Still Active — user logged out without closing and logged back in */}
      {showOwnShiftActive && (
        <div className="fixed inset-0 z-[9999] bg-black/50 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="bg-white dark:bg-gray-800 rounded-2xl shadow-2xl max-w-md w-full p-6 border border-gray-200 dark:border-gray-700">
            <div className="flex items-center gap-3 mb-4">
              <div className="w-12 h-12 rounded-xl bg-green-100 dark:bg-green-900/30 flex items-center justify-center">
                <Clock size={24} className="text-green-600 dark:text-green-400" />
              </div>
              <div>
                <h3 className="text-lg font-black text-gray-900 dark:text-white">Your Shift Is Still Active</h3>
                <p className="text-xs text-gray-400 dark:text-gray-500">Last session was not closed</p>
              </div>
            </div>
            <p className="text-sm text-gray-600 dark:text-gray-400 mb-6 leading-relaxed">
              Your previous shift is still open. You can <strong>continue</strong> on the same shift, or <strong>close it</strong> and start a new one.
            </p>
            <div className="flex gap-3">
              <button
                onClick={() => setShowOwnShiftActive(false)}
                className="flex-1 py-3 rounded-xl text-sm font-bold bg-green-500 text-white hover:bg-green-600 transition-all"
              >
                Continue Shift
              </button>
              <button
                onClick={() => { setShowOwnShiftActive(false); setShowShiftModal(true); }}
                className="flex-1 py-3 rounded-xl text-sm font-bold bg-amber-500 text-white hover:bg-amber-600 transition-all"
              >
                Close & Start New
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Other User on Shift Alert */}
      {showOtherUserShiftAlert && (
        <div className="fixed inset-0 z-[9999] bg-black/50 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="bg-white dark:bg-gray-800 rounded-2xl shadow-2xl max-w-md w-full p-6 border border-gray-200 dark:border-gray-700">
            <div className="flex items-center gap-3 mb-4">
              <div className="w-12 h-12 rounded-xl bg-blue-100 dark:bg-blue-900/30 flex items-center justify-center">
                <Clock size={24} className="text-blue-600 dark:text-blue-400" />
              </div>
              <div>
                <h3 className="text-lg font-black text-gray-900 dark:text-white">Shift In Progress</h3>
                <p className="text-xs text-gray-400 dark:text-gray-500">Another user is on shift</p>
              </div>
            </div>
            <p className="text-sm text-gray-600 dark:text-gray-400 mb-6 leading-relaxed">
              <strong>{showOtherUserShiftAlert}</strong> is currently on an active shift. You can continue without entering a shift, or start your own shift alongside them.
            </p>
            <div className="flex gap-3">
              <button
                onClick={() => setShowOtherUserShiftAlert(null)}
                className="flex-1 py-3 rounded-xl text-sm font-bold bg-gray-100 dark:bg-gray-700 text-gray-700 dark:text-gray-300 hover:bg-gray-200 dark:hover:bg-gray-600 transition-all"
              >
                Continue Without Shift
              </button>
              <button
                onClick={() => { setShowOtherUserShiftAlert(null); setShowShiftModal(true); }}
                className="flex-1 py-3 rounded-xl text-sm font-bold bg-amber-500 text-white hover:bg-amber-600 transition-all"
              >
                Enter Shift
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Login Shift Prompt — no existing shifts */}
      {showLoginShiftPrompt && (
        <div className="fixed inset-0 z-[9999] bg-black/50 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="bg-white dark:bg-gray-800 rounded-2xl shadow-2xl max-w-md w-full p-6 border border-gray-200 dark:border-gray-700">
            <div className="flex items-center gap-3 mb-4">
              <div className="w-12 h-12 rounded-xl bg-amber-100 dark:bg-amber-900/30 flex items-center justify-center">
                <Clock size={24} className="text-amber-600 dark:text-amber-400" />
              </div>
              <div>
                <h3 className="text-lg font-black text-gray-900 dark:text-white">Start a Shift?</h3>
                <p className="text-xs text-gray-400 dark:text-gray-500">Track your sales accurately</p>
              </div>
            </div>
            <p className="text-sm text-gray-600 dark:text-gray-400 mb-6 leading-relaxed">
              Would you like to open a cashier shift now? Starting a shift helps track your sales and cash accuracy.
            </p>
            <div className="flex gap-3">
              <button
                onClick={() => setShowLoginShiftPrompt(false)}
                className="flex-1 py-3 rounded-xl text-sm font-bold bg-gray-100 dark:bg-gray-700 text-gray-700 dark:text-gray-300 hover:bg-gray-200 dark:hover:bg-gray-600 transition-all"
              >
                Continue Without Shift
              </button>
              <button
                onClick={() => { setShowLoginShiftPrompt(false); setShowShiftModal(true); }}
                className="flex-1 py-3 rounded-xl text-sm font-bold bg-amber-500 text-white hover:bg-amber-600 transition-all"
              >
                Open Shift
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Cashier Shift Modal */}
      {showShiftModal && currentUser?.restaurantId && (
        <CashierShiftModal
          restaurantId={currentUser.restaurantId}
          restaurantName={restaurants.find(r => r.id === currentUser.restaurantId)?.name || 'Restaurant'}
          cashierName={currentUser.username}
          cashierUserId={currentUser.id}
          currencySymbol={(() => {
            const r = restaurants.find(r => r.id === currentUser.restaurantId);
            const c = r?.settings?.currency;
            return c === 'USD' ? '$' : c === 'SGD' ? 'S$' : c === 'IDR' ? 'Rp' : 'RM';
          })()}
          orders={orders}
          activeShift={activeShift}
          onShiftChanged={setActiveShift}
          onClose={() => setShowShiftModal(false)}
        />
      )}
      </div>
    </>
  );
};

export default App;
