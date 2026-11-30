import { useContext, useState } from 'react';
import { useTranslation } from 'react-i18next';
import GeneralModal from './GeneralModal.tsx';
import StyledInput from '../elements/StyledInput.tsx';
import FormRow from '../elements/FormRow.tsx';
import AlertBox from '../AlertBox.tsx';
import type { GeneralModalButtons } from '../../interfaces/interfaces.ts';
import { ChangePassword } from '../../database/firebase/services/AuthService.ts';
import { FIREBASE_ERRORS } from '../../store/FirebaseErrors.ts';
import { AuthContext } from '../../store/AuthContext.tsx';

export interface ChangePasswordModalProps {
  onClose: () => void;
}

export default function ChangePasswordModal({
  onClose,
}: ChangePasswordModalProps) {
  const { t } = useTranslation();
  const email = useContext(AuthContext).user?.email;
  const [oldPassword, setOldPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmation, setConfirmation] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState(false);

  if (!email) return null;

  const submit = async (): Promise<false> => {
    setError(null);
    if (!oldPassword || !newPassword) {
      setError(t('Password is missing'));
      return false;
    }
    if (newPassword.length < 6) {
      setError(t('Please check your password. It should be 6+ characters'));
      return false;
    }
    if (newPassword !== confirmation) {
      setError(t('Passwords mismatch'));
      return false;
    }
    if (newPassword === oldPassword) {
      setError(t('The new password must differ from the current one'));
      return false;
    }
    try {
      await ChangePassword({ oldPassword, newPassword });
      setSuccess(true);
      setOldPassword('');
      setNewPassword('');
      setConfirmation('');
      return false;
    } catch (err) {
      const code = (err as { code?: string })?.code || '';
      const message =
        FIREBASE_ERRORS[code as keyof typeof FIREBASE_ERRORS] ||
        code ||
        'Failed to change password';
      setError(t(message));
      return false;
    }
  };

  // Keep the button list stable: GeneralModal manipulates the clicked
  // button's DOM while the action runs.
  const buttons: GeneralModalButtons[] = [
    {
      primary: true,
      onClick: () => (success ? false : submit()),
      value: t('Change Password'),
      testId: 'changePasswordSubmit',
    },
    {
      onClick: onClose,
      value: t('Close'),
      testId: 'changePasswordCancel',
    },
  ];

  return (
    <GeneralModal
      buttons={buttons}
      inPlace={false}
      title={t('Change Password')}
      id="ChangePasswordModal"
    >
      <div className="text-center text-gray-700 dark:text-gray-300 mb-3">
        {email}
      </div>

      {!success && (
        <>
          <FormRow>
            <StyledInput
              type="password"
              name="old_password"
              value={oldPassword}
              onChange={(e) => setOldPassword(e.target.value)}
              label={t('Current Password')}
            />
          </FormRow>
          <FormRow>
            <StyledInput
              type="password"
              name="new_password"
              value={newPassword}
              onChange={(e) => setNewPassword(e.target.value)}
              label={t('New Password')}
            />
            <StyledInput
              type="password"
              name="new_password_confirmation"
              value={confirmation}
              onChange={(e) => setConfirmation(e.target.value)}
              label={t('Password Confirmation')}
            />
          </FormRow>
        </>
      )}

      {success && (
        <div className="mt-4 mb-4">
          <AlertBox
            message={t('Password changed successfully')}
            role={'success'}
          />
        </div>
      )}

      {error && (
        <div className="mt-4 mb-4" data-testid="changePasswordError">
          <AlertBox message={error} role={'warning'} />
        </div>
      )}
    </GeneralModal>
  );
}
