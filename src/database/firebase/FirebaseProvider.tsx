import type { ReactNode } from 'react';
import { useContext, useEffect, useRef, useState } from 'react';
import type {
  ContextDataType,
  ContextData,
  ContextDataValueType,
} from '../../interfaces/firebase.ts';
import {
  db,
  firebaseCollections,
  coldStartDays,
  firebaseModel,
  getCollection,
  modules,
} from './config.ts';
import type {
  InvoiceType,
  Lease,
  LeaseCompletion,
  ServiceCompleteData,
  ServiceData,
  SettingsItems,
  Shop,
  ShopType,
  StoreItem,
  StorePart,
  StyledSelectOption,
  Transaction,
  UserData,
} from '../../interfaces/interfaces.ts';
import PageLoading from '../../components/PageLoading.tsx';
import type { LoadingProgress } from '../../components/PageLoading.tsx';
import { DBContext } from '../DBContext.ts';
import { AuthContext } from '../../store/AuthContext.tsx';
import { addDoc, collection } from 'firebase/firestore';
import { ShopContext } from '../../store/ShopContext.tsx';
import { imageModel } from './storage.ts';
import type { LogEntry } from './FirebaseDBModel.ts';
import UnauthorizedComponent from '../../components/Unauthorized.tsx';
import { computeNextId } from '../../utils/recordId.ts';

const userIsolatedKeys: ContextDataType[] = [
  'services',
  'completions',
  'invoices',
  'transactions',
  'leases',
  'leaseCompletions',
];

/** Time-series collections limited to the last `coldStartDays` on a cold start */
const coldStartWindowedKeys: ContextDataType[] = [
  'services',
  'completions',
  'archive',
  'invoices',
  'transactions',
  'leases',
  'leaseCompletions',
];

export const FirebaseProvider = ({ children }: { children: ReactNode }) => {
  const authContext = useContext(AuthContext);
  const shopContext = useContext(ShopContext);
  const [ctxData, setCtxData] = useState<ContextData | null>(null);
  const [loadingProgress, setLoadingProgress] = useState<LoadingProgress>({
    current: 0,
    total: 1,
    label: 'Loading',
  });
  const renderAfterCalled = useRef(false);
  const contextLoadInFlight = useRef<Promise<void> | null>(null);
  // Collections whose full history was downloaded in this session; later
  // re-fetches (e.g. after a save) keep the full history instead of cutting it back
  const fullHistoryKeys = useRef(new Set<ContextDataType>());

  /** Max document age (days) to fetch when the collection has no local cache */
  const coldStartWindow = (key: ContextDataType, fullHistory = false) => {
    if (!coldStartWindowedKeys.includes(key)) {
      return undefined;
    }
    // Only a collection without cache is re-downloaded (a cached one is delta
    // synced), so only then does the full-history request apply to it
    if (fullHistory && !firebaseModel.getCached(firebaseCollections[key])) {
      fullHistoryKeys.current.add(key);
    }
    return fullHistoryKeys.current.has(key) ? undefined : coldStartDays;
  };

  const filterByOwner = <T,>(
    key: ContextDataType,
    data: T[],
    role?: string,
    settings?: SettingsItems,
    userShopIdsOverride?: string[],
    userShopNamesOverride?: string[],
  ): T[] => {
    const userRole = role ?? ctxData?.currentUser?.role;
    if (
      userIsolatedKeys.includes(key) &&
      userRole !== 'admin' &&
      authContext.user?.uid
    ) {
      const isolationMode =
        settings?.dataIsolationMode ??
        ctxData?.settings?.dataIsolationMode ??
        'shop';

      if (isolationMode === 'shop') {
        const userShopIds =
          userShopIdsOverride ?? ctxData?.currentUser?.shop_id;
        const userShopNames =
          userShopNamesOverride ??
          ctxData?.shops?.map((s) => s.name).filter(Boolean);
        if (userShopIds?.length) {
          return data.filter((item) => {
            const itemShop = (item as ContextDataValueType).docShop;
            if (itemShop) return userShopIds.includes(itemShop);

            // Fallback for legacy data without docShop
            const itemShopIds = (item as InvoiceType | Transaction).shop_id;
            if (itemShopIds?.length) {
              return itemShopIds.some((id) => userShopIds.includes(id));
            }

            const itemServiceName = (
              item as
                | ServiceData
                | LeaseCompletion
                | Lease
                | ServiceCompleteData
            ).service_name;
            if (itemServiceName && userShopNames?.length) {
              return userShopNames.includes(itemServiceName);
            }

            return false;
          });
        }
        return [];
      }

      const uid = authContext.user.uid;
      return data.filter((item) => {
        const itemUid = (item as { uid?: string }).uid;
        return !itemUid || itemUid === uid;
      });
    }
    return data;
  };

  const postProcessStoreData = async (array: StoreItem[] | StorePart[]) => {
    if (Array.isArray(array)) {
      for (const element of array) {
        if (element.name && element.image?.startsWith('screenshots/')) {
          element.image = await imageModel.getFileURL(element.image || '');
        } else if (
          element.name &&
          element.image?.startsWith('https://firebasestorage.googleapis.com')
        ) {
          element.image = imageModel.decodeStorageImageURL(element.image);
        }

        if (
          typeof element.storage === 'number' ||
          typeof element.storage === 'string'
        ) {
          element.storage = [Number(element.storage)];
        }
        if (typeof element.shop_id === 'string') {
          element.shop_id = [element.shop_id] as unknown as string[];
        }
        if (
          typeof element.storage_limit === 'number' ||
          typeof element.storage_limit === 'string'
        ) {
          element.storage_limit = [Number(element.storage_limit)];
        }
        if (
          typeof element.price === 'number' ||
          typeof element.price === 'string'
        ) {
          element.price = new Array(element.shop_id?.length || 1).fill(
            Number(element.price),
          );
        }
      }
    }
  };

  const getContextData = (fullHistory = false): Promise<void> => {
    // Prevent concurrent full-context loads; if one is in-flight, reuse its promise
    if (contextLoadInFlight.current) {
      return contextLoadInFlight.current;
    }
    const promise = _getContextDataImpl(fullHistory).finally(() => {
      contextLoadInFlight.current = null;
    });
    contextLoadInFlight.current = promise;
    return promise;
  };

  const _getContextDataImpl = async (fullHistory = false) => {
    const totalSteps =
      2 + // users + settings
      10 + // services, completions, shops, items, parts, archive, types, invoices, postProcess x2
      (modules.transactions ? 1 : 0) +
      (modules.leasing ? 2 : 0) +
      (modules.logs ? 1 : 0);
    let step = 0;
    const progress = (label: string) => {
      step++;
      setLoadingProgress({ current: step, total: totalSteps, label });
    };

    progress('Users');
    let users = (await getCollection(firebaseCollections.users)) as UserData[];
    let services: ServiceData[] = [];
    let completions: ServiceCompleteData[] = [];
    let settings: SettingsItems = {
      id: '',
      enableLogs: modules.logs,
      enableTransactions: modules.transactions,
      enableLeasing: modules.leasing,
      enableInvoiceNotes: true,
      enableExtendedInvoices: modules.advancedInvoices,
    };
    let user;
    let shops: Shop[] = [];
    let items: StoreItem[] = [];
    let parts: StorePart[] = [];
    let types: ShopType[] = [];
    let archive: ContextDataValueType[] = [];
    let invoices: InvoiceType[] = [];
    let transactions: Transaction[] = [];
    let leases: Lease[] = [];
    let leaseCompletions: LeaseCompletion[] = [];
    let logs: LogEntry[] = [];

    users = users.map((user) => {
      user.password = undefined;
      user.password_confirmation = undefined;
      return user;
    });

    if (authContext.user?.email) {
      user = users.find((user) => user.email === authContext.user?.email);

      if (!user) {
        console.error('User is not found in the Firestore settings');
      } else if (user.role !== 'admin') {
        console.log('User is not an admin, hence we do not load settings');
        users = [user];
        progress('Settings');
        const settingsRaw = (
          await getCollection<SettingsItems>(firebaseCollections.settings)
        )[0];
        settings = {
          id: settingsRaw.id,
          serviceAgreement: settingsRaw.serviceAgreement,
          companyName: settingsRaw.companyName,
          address: settingsRaw.address,
          email: settingsRaw.email,
          enableLogs: modules.logs && settingsRaw.enableLogs,
          enableTransactions:
            modules.transactions && settingsRaw.enableTransactions,
          enableLeasing: modules.leasing && settingsRaw.enableLeasing,
          enableInvoiceNotes: settingsRaw.enableInvoiceNotes,
          enableExtendedInvoices:
            modules.advancedInvoices && settingsRaw.enableExtendedInvoices,
          downloadArchives: settingsRaw.downloadArchives,
          dataIsolationMode: settingsRaw.dataIsolationMode,
          signaturesMigratedAt: settingsRaw.signaturesMigratedAt,
        };
      } else {
        progress('Settings');
        settings =
          (
            await getCollection<SettingsItems>(firebaseCollections.settings)
          )[0] || settings;
        settings.enableLogs = modules.logs && settings.enableLogs;
        settings.enableTransactions =
          modules.transactions && settings.enableTransactions;
        settings.enableLeasing = modules.leasing && settings.enableLeasing;
        settings.enableExtendedInvoices =
          modules.advancedInvoices && settings.enableExtendedInvoices;
        if (modules.logs) {
          progress('Logs');
          logs = (await getCollection(
            firebaseCollections.logs,
            false,
            30,
          )) as unknown as LogEntry[];
        }
      }
    }

    await firebaseModel.resetCachesAfterSignatureMigration(
      settings.signaturesMigratedAt,
      [
        firebaseCollections.services,
        firebaseCollections.completions,
        firebaseCollections.leases,
        firebaseCollections.leaseCompletions,
        firebaseCollections.archive,
      ],
    );

    if (user) {
      const isShopMode = (settings.dataIsolationMode ?? 'shop') === 'shop';
      const ownerUid =
        user.role !== 'admin' && !isShopMode
          ? authContext.user?.uid
          : undefined;

      progress('services');
      services = (await getCollection(
        firebaseCollections.services,
        false,
        coldStartWindow('services', fullHistory),
        ownerUid,
      )) as ServiceData[];
      progress('completions');
      completions = (await getCollection(
        firebaseCollections.completions,
        false,
        coldStartWindow('completions', fullHistory),
        ownerUid,
      )) as ServiceCompleteData[];
      progress('shops');
      shops = (await getCollection(firebaseCollections.shops)) as Shop[];
      progress('items');
      items = (await getCollection(firebaseCollections.items)) as StoreItem[];
      progress('parts');
      parts = (await getCollection(firebaseCollections.parts)) as StorePart[];
      progress('archive');
      archive = (await getCollection(
        firebaseCollections.archive,
        false,
        coldStartWindow('archive', fullHistory),
      )) as ContextDataValueType[];
      progress('types');
      types = (await getCollection(
        firebaseCollections.types,
      )) as ContextDataValueType[];
      progress('Invoices');
      invoices = (await getCollection(
        firebaseCollections.invoices,
        false,
        coldStartWindow('invoices', fullHistory),
        ownerUid,
      )) as InvoiceType[];
      if (modules.transactions) {
        progress('Transactions');
        transactions = (await getCollection(
          firebaseCollections.transactions,
          false,
          coldStartWindow('transactions', fullHistory),
          ownerUid,
        )) as Transaction[];
      }
      if (modules.leasing) {
        progress('Leases');
        leases = (await getCollection(
          firebaseCollections.leases,
          false,
          coldStartWindow('leases', fullHistory),
          ownerUid,
        )) as Transaction[];
        progress('completions');
        leaseCompletions = (await getCollection(
          firebaseCollections.leaseCompletions,
          false,
          coldStartWindow('leaseCompletions', fullHistory),
          ownerUid,
        )) as Transaction[];
      }
    }

    if (user?.shop_id?.length) {
      if (typeof user.shop_id === 'string') {
        user.shop_id = [user.shop_id as string];
      }
      shops = shops.filter((shop) =>
        user.shop_id.find((shop_id: string) => shop.id.includes(shop_id)),
      );
      items = items.filter((item) =>
        user.shop_id.find((shop_id: string) => item.shop_id?.includes(shop_id)),
      );
      parts = parts.filter((part) =>
        user.shop_id.find((shop_id: string) => part.shop_id?.includes(shop_id)),
      );
      if (
        !shopContext.shop?.id ||
        !user.shop_id.includes(shopContext.shop?.id)
      ) {
        shopContext.setShop(shops[0]);
      }
    }

    const userRole = user?.role as string | undefined;
    const userShopIds = user?.shop_id as string[] | undefined;
    const userShopNames = shops.map((s) => s.name).filter(Boolean) as string[];
    const filterOwned = <T,>(key: ContextDataType, data: T[]) =>
      filterByOwner(key, data, userRole, settings, userShopIds, userShopNames);
    services = filterOwned('services', services);
    completions = filterOwned('completions', completions);
    invoices = filterOwned('invoices', invoices);
    transactions = filterOwned('transactions', transactions);
    leases = filterOwned('leases', leases);
    leaseCompletions = filterOwned('leaseCompletions', leaseCompletions);

    progress('items');
    await postProcessStoreData(items);
    progress('parts');
    await postProcessStoreData(parts);

    firebaseModel.sync(0);

    firebaseModel.enableTransactions = !!settings.enableTransactions;
    firebaseModel.enableLogs = !!settings.enableLogs;
    if (typeof settings.vatPercent !== 'undefined') {
      // Configure VAT used for automatic transaction calculations
      firebaseModel.setVat(settings.vatPercent);
    }
    setCtxData({
      shops,
      items,
      parts,
      services,
      completions,
      settings,
      users,
      currentUser: user,
      archive,
      types,
      deleted: await firebaseModel.getAll('deleted'),
      invoices,
      logs: logs || [],
      transactions,
      leases,
      leaseCompletions,
    });
  };

  const removeContextData = async (key: ContextDataType, id: string) => {
    if (ctxData && Array.isArray(ctxData[key]) && key !== 'settings') {
      const filteredData = ctxData[key].filter((item) => item.id !== id);
      if (filteredData.length !== ctxData[key].length) {
        await firebaseModel.remove(id, firebaseCollections[key]);
        ctxData[key] = [...filteredData];
        const cachedRecycleBin = firebaseModel.getCached('deleted');
        if (cachedRecycleBin) {
          ctxData.deleted = cachedRecycleBin;
        }

        setCtxData({
          ...ctxData,
        });
        return ctxData[key];
      }
    }

    return ctxData ? ctxData[key] : null;
  };

  const restoreContextData = async (id: string) => {
    if (ctxData && ctxData.deleted) {
      await firebaseModel.restore(id);
      const filteredData = ctxData.deleted.filter((item) => item.id !== id);
      ctxData.deleted = [...filteredData];
      setCtxData({
        ...ctxData,
      });
      return ctxData.deleted;
    }
    return ctxData ? ctxData.deleted : null;
  };

  const removePermanentCtxData = async (id: string) => {
    const deleted = await firebaseModel.removePermanent(id);
    if (ctxData && ctxData.deleted && deleted) {
      ctxData.deleted = [...deleted];
      setCtxData({
        ...ctxData,
      });
    }
    return deleted;
  };

  const removePermanentCtxDataList = async (id: string[]) => {
    const deleted = await firebaseModel.removeAllPermanent(id);
    if (ctxData && ctxData.deleted && deleted) {
      ctxData.deleted = [...deleted];
      setCtxData({
        ...ctxData,
      });
    }
    return deleted;
  };

  const updateContextData = async (
    key: ContextDataType,
    item: ContextDataValueType,
    archive?: boolean,
  ) => {
    if (!item) {
      console.error('There is no data provided for saving');
      return ctxData ? ctxData[key] : null;
    }

    if (userIsolatedKeys.includes(key) && authContext.user?.uid && !item.uid) {
      item.uid = authContext.user.uid;
    }
    if (
      userIsolatedKeys.includes(key) &&
      !item.docShop &&
      shopContext.shop?.id
    ) {
      item.docShop = shopContext.shop.id;
    }

    await firebaseModel.update(item, key);
    if (archive) {
      item.docType = key;
      item.docParent = item.id;
      // eslint-disable-next-line @typescript-eslint/ban-ts-comment
      // @ts-expect-error
      delete item.id;

      const document = await addDoc(
        collection(db, firebaseCollections.archive),
        item,
      ).catch((e) => {
        console.error(e);
      });
      if (document && ctxData && ctxData.archive) {
        ctxData.archive.unshift({ ...item, id: document.id });
      }
      item.id = item.docParent;
    }

    console.log('Updated document with ID:', item.id, ' in ', key);

    if (ctxData) {
      // FirebaseModel above build up the cache, so we need just to refresh data from it here
      const cachedData = firebaseModel.getCached(key);
      if (cachedData) {
        if (key === 'settings') {
          ctxData.settings = cachedData[0];
          firebaseModel.enableLogs = !!ctxData.settings.enableLogs;
          firebaseModel.enableTransactions =
            !!ctxData.settings.enableTransactions;
        } else {
          ctxData[key] = filterByOwner(key, cachedData);
        }
      } else {
        console.warn('Failed to fetch data from local cache');
      }
    }

    setCtxData(
      ctxData
        ? {
            ...ctxData,
          }
        : null,
    );

    return ctxData ? ctxData[key] : null;
  };

  const updateContextBatched = async (
    key: ContextDataType,
    items: ContextDataValueType[],
  ) => {
    if (userIsolatedKeys.includes(key) && authContext.user?.uid) {
      const uid = authContext.user.uid;
      const docShop = shopContext.shop?.id;
      for (const item of items) {
        if (!item.uid) {
          item.uid = uid;
        }
        if (!item.docShop && docShop) {
          item.docShop = docShop;
        }
      }
    }
    await firebaseModel.updateAll(items, key);

    if (ctxData) {
      // FirebaseModel above build up the cache, so we need just to refresh data from it here
      const cachedData = firebaseModel.getCached(key);
      if (cachedData) {
        if (key === 'settings') {
          ctxData[key] = cachedData[0];
        } else {
          ctxData[key] = filterByOwner(key, cachedData);
        }
      } else {
        console.warn('Failed to fetch data from local cache');
      }
    }

    setCtxData(
      ctxData
        ? {
            ...ctxData,
          }
        : null,
    );

    return ctxData ? ctxData[key] : null;
  };

  const getType = (
    type: 'part' | 'item' | 'service',
    lang: 'hu' | 'en' = 'hu',
  ): StyledSelectOption[] => {
    if (ctxData && ctxData.types) {
      return ctxData.types
        .filter((t) => t.category === type)
        .map((type) => {
          return {
            value: type.name || '',
            name:
              (type.translations ? type.translations[lang] : type.name) || '',
          };
        });
    }
    return [];
  };

  const getOwnerUid = () => {
    if (ctxData?.currentUser?.role === 'admin') return undefined;
    const isShopMode =
      (ctxData?.settings?.dataIsolationMode ?? 'shop') === 'shop';
    if (isShopMode) return undefined;
    return authContext.user?.uid;
  };

  const refreshData = async (key?: ContextDataType, fullHistory = false) => {
    if (key) {
      // Only re-fetch the single requested collection instead of all collections
      firebaseModel.invalidateCache(key);
      const ownerUid = userIsolatedKeys.includes(key)
        ? getOwnerUid()
        : undefined;
      let freshData = await getCollection(
        firebaseCollections[key],
        false,
        coldStartWindow(key, fullHistory),
        ownerUid,
      );
      if (key === 'items' || key === 'parts') {
        await postProcessStoreData(freshData as StoreItem[] | StorePart[]);
      }
      freshData = filterByOwner(key, freshData);
      setCtxData((prev) => {
        if (!prev) return prev;
        if (key === 'settings') {
          return {
            ...prev,
            settings: (freshData as SettingsItems[])[0] ?? prev.settings,
          };
        }
        return { ...prev, [key]: freshData };
      });
      firebaseModel.sync();
    } else {
      await getContextData(fullHistory);
    }
  };

  const updateLatestContext = async (key: ContextDataType) => {
    // Validation step
    if (ctxData && key !== 'settings') {
      const ownerUid = userIsolatedKeys.includes(key)
        ? getOwnerUid()
        : undefined;
      ctxData[key] = filterByOwner(
        key,
        await getCollection(
          firebaseCollections[key],
          false,
          coldStartWindow(key),
          ownerUid,
        ),
      );
    } else if (ctxData && key === 'settings') {
      const settings = (await getCollection(
        firebaseCollections.settings,
      )) as SettingsItems[];
      if (settings) {
        ctxData.settings = settings[0];
      }
    }
    setCtxData(
      ctxData
        ? {
            ...ctxData,
          }
        : null,
    );

    return ctxData ? ctxData[key] : null;
  };

  const getRemoteEntry = async (key: ContextDataType, id: string) => {
    return (await firebaseModel.getRemoteDoc(firebaseCollections[key], id)) as
      | ContextDataValueType
      | null
      | undefined;
  };

  const getNextId = async (
    key: 'services' | 'leases',
    shopId?: string,
    floor = 0,
  ): Promise<string> => {
    const table = firebaseCollections[key];
    // The whole local cache (not the owner-filtered context list) plus the
    // server maximum, so ids of records we do not hold locally are skipped too
    const local = (firebaseModel.getCached(table) ||
      firebaseModel.getCached(key) ||
      []) as { id: string }[];
    const deleted = (firebaseModel.getCached('deleted') ||
      []) as ContextDataValueType[];
    return computeNextId({
      local,
      deleted,
      shops: ctxData?.shops,
      shopId,
      floor,
      getServerMax: (localMax) =>
        firebaseModel.getHighestNumericId(table, localMax),
      isTakenRemotely: async (id) => {
        const existing = await firebaseModel.getRemoteDoc(table, id);
        return existing === undefined ? undefined : existing !== null;
      },
    });
  };

  useEffect(() => {
    if (!renderAfterCalled.current) {
      console.log('Load context data');
      imageModel
        .loadPersisted()
        .finally(() => firebaseModel.loadPersisted())
        .finally(() =>
          imageModel.integrityCheck(firebaseModel.getCached('parts')),
        )
        .finally(() =>
          imageModel.integrityCheck(firebaseModel.getCached('items')),
        )
        .finally(() => getContextData())
        .finally(() => firebaseModel.setUser(authContext.user))
        .finally(() => firebaseModel.setShopId(shopContext.shop?.id));
    }

    renderAfterCalled.current = true;
    // eslint-disable-next-line
  }, []);

  return (
    <DBContext.Provider
      value={{
        data: ctxData as ContextData,
        refreshData: refreshData,
        setData: updateContextData,
        removeData: removeContextData,
        restoreData: restoreContextData,
        removePermanentData: removePermanentCtxData,
        removePermanentDataList: removePermanentCtxDataList,
        refreshImagePointers: postProcessStoreData,
        uploadDataBatch: updateContextBatched,
        getType: getType,
        updateLatest: updateLatestContext,
        getNextId,
        getRemoteEntry,
      }}
    >
      {ctxData && ctxData.currentUser && children}
      {ctxData && !ctxData.currentUser && <UnauthorizedComponent />}
      {!ctxData && <PageLoading progress={loadingProgress} />}
    </DBContext.Provider>
  );
};
