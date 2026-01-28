import { initializeApp, cert, getApps } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { readFileSync } from 'fs';
import { resolve } from 'path';

const config = useRuntimeConfig();

let firebaseApp;

if (getApps().length === 0) {
  let serviceAccount = config.firebaseServiceAccount;

  // Si es una ruta relativa (empieza con ./ o ../), intentamos resolverla
  if (typeof serviceAccount === 'string' && (serviceAccount.startsWith('./') || serviceAccount.startsWith('../'))) {
    try {
      // Intentamos leer el archivo
      const path = resolve(process.cwd(), serviceAccount);
      const content = readFileSync(path, 'utf-8');
      serviceAccount = JSON.parse(content);
    } catch (e) {
      console.error('Error reading service account file:', e);
    }
  } else if (typeof serviceAccount === 'string' && serviceAccount.startsWith('{')) {
    // Si es un string JSON
    serviceAccount = JSON.parse(serviceAccount);
  }

  firebaseApp = initializeApp({
    credential: cert(serviceAccount)
  });
} else {
  firebaseApp = getApps()[0];
}

export const adminAuth = getAuth(firebaseApp);
