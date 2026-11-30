import type {
  ServiceCompleteData,
  ServiceData,
  SettingsItems,
} from '../interfaces/interfaces.ts';
import { serviceStatusList } from '../interfaces/interfaces.ts';
import type { PDFData } from '../interfaces/pdf.ts';
import type { TFunction } from 'i18next';

export interface PrintableDataProps {
  data: PDFData;
  signature?: string;
  signatureRef?: string;
  printNow?: boolean;
}

// Empty costs print as blank instead of "undefined HUF"
export const withCurrency = (value?: string | number | null) =>
  value === undefined || value === null || value === '' ? '' : value + ' HUF';

export const serviceDataToPrintable = (
  item: ServiceData,
  settings: SettingsItems,
  t: TFunction,
  printNow = true,
): PrintableDataProps => {
  return {
    printNow: printNow,
    data: [
      { '': t('Client') },
      [{ [t('Name')]: item.client_name || '' }],
      [{ [t('Phone')]: item.client_phone || '' }],
      [{ [t('Email')]: item.client_email || '' }],

      { '': t('Recipient') },
      [{ [t('Name')]: item.service_name || '' }],
      [{ [t('Address')]: item.service_address || '' }],
      [{ [t('Email')]: item.service_email || '' }],

      { '': t('Item and service details') },
      [{ [t('Type')]: (item.type || '')?.split(',').join(', ') }],
      [{ [t('Description')]: item.description || '' }],
      [{ [t('status')]: t(item.serviceStatus || serviceStatusList[0]) }],
      [{ [t('Guaranteed')]: t(item.guaranteed || 'no') }],
      [{ [t('Accessories')]: item.accessories || '' }],
      [{ [t('Repair Description')]: item.repair_description || '' }],
      [{ [t('Expected cost')]: withCurrency(item.expected_cost) }],
      [{ [t('Note')]: item.note || '' }],
      [],
      settings?.serviceAgreement || '',
      [],
      [{ [t('Date')]: item.date || '' }],

      /*[{ Name: item.client_name }, { Phone: '0630555555' }],
                    [{ Address: '7474 New York' }],
                    {'': 'Recipient'},
                    ['Content'],*/
    ],
    signature: item.signature,
    signatureRef: item.signatureRef,
  };
};

export const completionFormToPrintable = (
  item: ServiceCompleteData,
  t: TFunction,
  printNow = true,
): PrintableDataProps => {
  return {
    printNow: printNow,
    data: [
      { '': t('Client') },
      [{ [t('Name')]: item.client_name || '' }],
      [{ [t('Phone')]: item.client_phone || '' }],
      [{ [t('Email')]: item.client_email || '' }],

      { '': t('Recipient') },
      [{ [t('Name')]: item.service_name || '' }],
      [{ [t('Address')]: item.service_address || '' }],
      [{ [t('Email')]: item.service_email || '' }],

      { '': t('Item and service details') },
      [{ [t('Type')]: (item.type || '')?.split(',').join(', ') }],
      [{ [t('Description')]: item.description || '' }],
      [{ [t('Guaranteed')]: t(item.guaranteed || 'no') }],
      [{ [t('Accessories')]: item.accessories || '' }],
      [{ [t('Repair Description')]: item.repair_description || '' }],
      [{ [t('Repair Cost')]: withCurrency(item.repair_cost) }],
      [],
      [{ [t('Date')]: item.date || '' }],
    ],
    signature: item.signature ? item.signature : undefined,
    signatureRef: item.signatureRef,
  };
};

export const formatChanges = (changes: {
  [key: string]: { from: string; to: string };
}) => {
  const entries = Object.entries(changes);

  return entries.map(([field, { from, to }]) => (
    <div key={field}>
      <strong>{capitalize(field)}</strong>: {from} → {to}
    </div>
  ));
};

export function capitalize(str: string) {
  return str.charAt(0).toUpperCase() + str.slice(1);
}
