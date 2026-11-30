import { useContext, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { DBContext } from '../database/DBContext.ts';
import { useTranslation } from 'react-i18next';
import StyledInput from '../components/elements/StyledInput.tsx';
import type { SettingsItems } from '../interfaces/interfaces.ts';
import UnauthorizedComponent from '../components/Unauthorized.tsx';
import type { BackupData } from '../database/backup/BackupDBModel.ts';
import BackupDBModel from '../database/backup/BackupDBModel.ts';
import TableViewComponent, {
  TableViewActions,
} from '../components/elements/TableViewComponent.tsx';
import { downloadAsFile } from '../utils/general.ts';
import { PageHead } from '../components/elements/PageHead.tsx';
import {
  BsFillPlusCircleFill,
  BsGear,
  BsBuilding,
  BsFillFloppy2Fill,
} from 'react-icons/bs';
import type { CommonCollectionData } from '../interfaces/firebase.ts';
import StyledToggle from '../components/elements/StyledToggle.tsx';
import { modules } from '../database/firebase/config.ts';
import { hostingDefaults } from '../constants/hosting.ts';

function Settings() {
  const dbContext = useContext(DBContext);
  const { t } = useTranslation();
  const { t: terms } = useTranslation('terms');

  const initialSettings = dbContext?.data.settings || {
    id: '',
    companyName: '',
    address: '',
    taxId: '',
    registrationNumber: '',
    bankAccount: '',
    phone: '',
    email: '',
    smtpServer: '',
    port: '',
    username: '',
    password: '',
    useSSL: false,

    serviceAgreement: '',
    rentalConditions: '',

    enableLogs: false,
    enableTransactions: false,
    enableLeasing: false,
    enableInvoiceNotes: false,
    enableExtendedInvoices: false,
    downloadArchives: false,
  };

  const [shouldSave, setShouldSave] = useState(false);
  const [settingsItems, setSettingsItems] =
    useState<SettingsItems>(initialSettings);

  const [localBackups, setLocalBackups] = useState<BackupData[]>([]);
  const backupDB = useRef(new BackupDBModel());

  const changeType = (e: React.ChangeEvent<HTMLInputElement>) => {
    const { name, value, type, checked } = e.target;
    setSettingsItems((prevDetails) => ({
      ...prevDetails,
      [name]: type === 'checkbox' ? checked : value,
    }));
    setShouldSave(true);
  };

  const saveFirebaseSettings = async () => {
    await dbContext?.setData('settings', settingsItems);
    setShouldSave(false);
  };

  const handleSubmit = (e?: React.MouseEvent) => {
    e?.preventDefault();

    void saveFirebaseSettings();
  };

  const tableLines = localBackups.map((item) => {
    const stats = [
      t('Shops') + ': ' + (item?.shops as CommonCollectionData[]).length,
      t('Items') + ': ' + (item?.items as CommonCollectionData[]).length,
      t('Parts') + ': ' + (item?.parts as CommonCollectionData[]).length,
      t('services') + ': ' + (item?.services as CommonCollectionData[]).length,
    ].join(', ');

    return [
      item.id,
      new Date(item.updated).toLocaleString(),
      stats,
      TableViewActions({
        onSave: () => {
          downloadAsFile('backup_' + item.id + '.json', JSON.stringify(item));
        },
        onRemove: () => {
          if (window.confirm(t('Are you sure you wish to delete this Item?'))) {
            backupDB.current.remove(item.id).then((backups) => {
              setLocalBackups([...backups]);
            });
          }
        },
      }),
    ];
  });

  useEffect(() => {
    if (backupDB.current) {
      backupDB.current.loadPersisted().then(() => {
        setLocalBackups(backupDB.current.getAll());
      });
    }
  }, []);

  if (!dbContext?.data.currentUser) {
    return <UnauthorizedComponent />;
  }

  return (
    <>
      <PageHead
        title={t('Settings')}
        buttons={
          shouldSave
            ? [
                {
                  value: (
                    <div className="flex items-center gap-1">
                      <BsFillFloppy2Fill /> {t('Save Settings')}
                    </div>
                  ),
                  onClick: handleSubmit,
                },
              ]
            : undefined
        }
      />

      <div className="grid grid-cols-1 md:grid-cols-3 gap-6 max-w-screen-xl w-full self-center justify-center">
        <div className="md:col-span-2 bg-white dark:bg-gray-900 rounded-lg shadow-md p-6">
          <div className="flex items-center mb-4">
            <BsBuilding className="text-gray-700 dark:text-gray-300 mr-2 text-xl" />
            <h2 className="text-xl font-semibold text-gray-800 dark:text-white">
              {t('Company Details')}
            </h2>
          </div>

          <form className="w-full">
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4 mb-6">
              <StyledInput
                type="text"
                name="companyName"
                value={settingsItems.companyName}
                onChange={changeType}
                label={t('Company Name')}
              />
              <StyledInput
                type="text"
                name="address"
                value={settingsItems.address}
                onChange={changeType}
                label={t('Address')}
              />
              <StyledInput
                type="text"
                name="taxId"
                value={settingsItems.taxId}
                onChange={changeType}
                label={t('Tax ID')}
              />
              <StyledInput
                type="text"
                name="registrationNumber"
                value={settingsItems.registrationNumber}
                onChange={changeType}
                label={t('Registration Number')}
              />
              <StyledInput
                type="text"
                name="bankAccount"
                value={settingsItems.bankAccount}
                onChange={changeType}
                label={t('Bank Account Number')}
              />
              <StyledInput
                type="text"
                name="phone"
                value={settingsItems.phone}
                onChange={changeType}
                label={t('Phone')}
              />
              <StyledInput
                type="text"
                name="email"
                value={settingsItems.email}
                onChange={changeType}
                label={t('Email')}
              />
            </div>

            <div className="mb-6">
              <StyledInput
                type="textarea"
                name="serviceAgreement"
                value={settingsItems.serviceAgreement}
                onChange={(e) => changeType(e)}
                label={t('Service Agreement')}
              />
            </div>

            <div className="mb-6">
              <StyledInput
                type="textarea"
                name="rentalConditions"
                value={settingsItems.rentalConditions}
                onChange={(e) => changeType(e)}
                label={t('Rental Conditions')}
              />
            </div>
          </form>
        </div>

        {dbContext?.data.currentUser.role === 'admin' && (
          <div className="bg-white dark:bg-gray-900 rounded-lg shadow-md p-6">
            <div className="flex items-center mb-4">
              <BsGear className="text-gray-700 dark:text-gray-300 mr-2 text-xl" />
              <h2 className="text-xl font-semibold text-gray-800 dark:text-white">
                {t('Feature Settings')}
              </h2>
            </div>

            <div className="space-y-4">
              <StyledToggle
                label={t('Enable Logs')}
                name="enableLogs"
                checked={!!settingsItems.enableLogs}
                onChange={(e) => modules.logs && changeType(e)}
                description={t('Logs tracking for system activities')}
              />

              <StyledToggle
                label={t('Enable Transactions')}
                name="enableTransactions"
                checked={!!settingsItems.enableTransactions}
                onChange={(e) => modules.transactions && changeType(e)}
                description={t(
                  'Transaction management for financial operations',
                )}
              />

              <StyledToggle
                label={t('Enable Leasing')}
                name="enableLeasing"
                checked={!!settingsItems.enableLeasing}
                onChange={(e) => modules.leasing && changeType(e)}
                description={t('Leasing functionality for rental operations')}
              />

              <StyledToggle
                label={t('Enable Invoice Notes')}
                name="enableInvoiceNotes"
                checked={!!settingsItems.enableInvoiceNotes}
                onChange={changeType}
                description={t('Simple invoices as form of notes')}
              />

              <StyledToggle
                label={t('Enable Extended Invoices')}
                name="enableExtendedInvoices"
                checked={!!settingsItems.enableExtendedInvoices}
                onChange={(e) => modules.advancedInvoices && changeType(e)}
                description={t(
                  'Enhanced invoice functionality with additional fields',
                )}
              />

              <StyledToggle
                label={t('Download Archives')}
                name="downloadArchives"
                checked={!!settingsItems.downloadArchives}
                onChange={changeType}
                description={t(
                  'The Update button also downloads data older than 6 months',
                )}
              />

              <StyledToggle
                label={t('Shop-based Data Sharing')}
                name="dataIsolationMode"
                checked={settingsItems.dataIsolationMode !== 'user'}
                onChange={(e) => {
                  const value = e.target.checked ? 'shop' : 'user';
                  setSettingsItems((prev) => ({
                    ...prev,
                    dataIsolationMode: value,
                  }));
                  setShouldSave(true);
                }}
                description={t(
                  'When enabled, shop members can see all documents belonging to their shops instead of only their own',
                )}
              />
            </div>
          </div>
        )}

        <div className="md:col-span-2 bg-white dark:bg-gray-900 rounded-lg shadow-md p-6">
          <div className="flex items-center mb-4">
            <BsBuilding className="text-gray-700 dark:text-gray-300 mr-2 text-xl" />
            <h2 className="text-xl font-semibold text-gray-800 dark:text-white">
              {terms('hosting.title')}
            </h2>
          </div>

          <form className="w-full">
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4 mb-6">
              <StyledInput
                type="text"
                name="hostingProvider"
                value={settingsItems.hostingProvider || ''}
                onChange={changeType}
                label={terms('hosting.providerLabel')}
                placeholder={hostingDefaults.provider}
              />
              <StyledInput
                type="text"
                name="hostingHq"
                value={settingsItems.hostingHq || ''}
                onChange={changeType}
                label={terms('hosting.hqLabel')}
                placeholder={hostingDefaults.hq}
              />
              <StyledInput
                type="text"
                name="hostingBranch"
                value={settingsItems.hostingBranch || ''}
                onChange={changeType}
                label={terms('hosting.branchLabel')}
                placeholder={hostingDefaults.branch}
              />
              <StyledInput
                type="text"
                name="hostingTax"
                value={settingsItems.hostingTax || ''}
                onChange={changeType}
                label={terms('hosting.taxLabel')}
                placeholder={hostingDefaults.tax}
              />
              <StyledInput
                type="text"
                name="hostingVat"
                value={settingsItems.hostingVat || ''}
                onChange={changeType}
                label={terms('hosting.vatLabel')}
                placeholder={hostingDefaults.vat}
              />
              <StyledInput
                type="text"
                name="hostingReg"
                value={settingsItems.hostingReg || ''}
                onChange={changeType}
                label={terms('hosting.regLabel')}
                placeholder={hostingDefaults.reg}
              />
              <StyledInput
                type="text"
                name="hostingAccount"
                value={settingsItems.hostingAccount || ''}
                onChange={changeType}
                label={terms('hosting.accountLabel')}
                placeholder={hostingDefaults.account}
              />
              <StyledInput
                type="text"
                name="hostingSwift"
                value={settingsItems.hostingSwift || ''}
                onChange={changeType}
                label={terms('hosting.swiftLabel')}
                placeholder={hostingDefaults.swift}
              />
              <StyledInput
                type="text"
                name="hostingIban"
                value={settingsItems.hostingIban || ''}
                onChange={changeType}
                label={terms('hosting.ibanLabel')}
                placeholder={hostingDefaults.iban}
              />
              <StyledInput
                type="text"
                name="hostingWebsite"
                value={settingsItems.hostingWebsite || ''}
                onChange={changeType}
                label={terms('hosting.websiteLabel')}
                placeholder={hostingDefaults.website}
              />
              <StyledInput
                type="text"
                name="hostingEmail"
                value={settingsItems.hostingEmail || ''}
                onChange={changeType}
                label={terms('hosting.emailLabel')}
                placeholder={hostingDefaults.email}
              />
              <StyledInput
                type="text"
                name="hostingPhone"
                value={settingsItems.hostingPhone || ''}
                onChange={changeType}
                label={terms('hosting.phoneLabel')}
                placeholder={hostingDefaults.phone}
              />
            </div>
          </form>
        </div>
      </div>
      {dbContext?.data.currentUser.role === 'admin' && (
        <div className="w-full place-content-center flex flex-row">
          <div className="max-w-screen-xl w-full place-items-center flex flex-row mt-4">
            <PageHead
              title={t('Local Backup')}
              buttons={[
                {
                  value: <BsFillPlusCircleFill />,
                  onClick: () => {
                    if (
                      window.confirm(t('Are you sure to create a new backup?'))
                    ) {
                      backupDB.current.add().then((backups) => {
                        setLocalBackups([...backups]);
                      });
                    }
                  },
                },
              ]}
            />
          </div>
        </div>
      )}
      {dbContext?.data.currentUser.role === 'admin' && (
        <div
          className="flex flex-row text-sm text-left text-gray-500 dark:text-gray-400 max-w-screen-xl w-full shadow-md self-center
                 bg-white rounded-b dark:bg-gray-900 p-4"
        >
          <TableViewComponent
            header={['ID', t('Date'), t('Stats'), t('Actions')]}
            lines={tableLines}
          />
        </div>
      )}
      <div className="w-full flex justify-center mt-4">
        <Link
          to="/?page=terms"
          className="text-zinc-600 dark:text-zinc-400 underline"
          data-testid="settings-terms-link"
        >
          {t('Terms and Conditions')}
        </Link>
      </div>
    </>
  );
}

export default Settings;
