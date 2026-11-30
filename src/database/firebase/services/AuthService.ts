import {
  createUserWithEmailAndPassword,
  EmailAuthProvider,
  reauthenticateWithCredential,
  signInWithEmailAndPassword,
  signOut,
  updatePassword,
} from 'firebase/auth';
import { firebaseAuth } from '../config.ts';
import type {
  LoginFormValues,
  UserFormValues,
} from '../../../interfaces/interfaces.ts';

// Persistence is configured centrally in firebase/config.ts using initializeAuth

export const SignIn = async ({ email, password }: LoginFormValues) => {
  return firebaseAuth
    ? await signInWithEmailAndPassword(firebaseAuth, email, password)
    : { user: null };
};

export const SignUp = async ({ email, password }: UserFormValues) => {
  return firebaseAuth
    ? await createUserWithEmailAndPassword(firebaseAuth, email, password)
    : { user: null };
};

export const SignOut = async () => {
  if (firebaseAuth) {
    await signOut(firebaseAuth);
  }
};

export interface ChangePasswordValues {
  oldPassword: string;
  newPassword: string;
}

/**
 * Changes the password of the currently signed-in user.
 * Re-authenticates with the old password first (Firebase requires a recent
 * login), then updates in place so the session stays valid.
 */
export const ChangePassword = async ({
  oldPassword,
  newPassword,
}: ChangePasswordValues) => {
  const currentUser = firebaseAuth?.currentUser;
  if (!currentUser?.email) {
    throw { code: 'auth/user-not-found' };
  }
  const credential = EmailAuthProvider.credential(
    currentUser.email,
    oldPassword,
  );
  await reauthenticateWithCredential(currentUser, credential);
  await updatePassword(currentUser, newPassword);
};
