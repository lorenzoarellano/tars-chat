import { Server as SocketServer } from 'socket.io';
import { adminAuth } from '../utils/firebase';
import { db } from '../utils/db';
import { users, tarsClients } from '../database/schema';
import { eq, and } from 'drizzle-orm';

export default defineNitroPlugin((nitroApp) => {
  const globalAny = global as any;

  nitroApp.hooks.hook('request', (event) => {
    // @ts-ignore
    const httpServer = event.node.req.socket?.server;

    if (!httpServer || globalAny._io) {
      return;
    }

    const io = new SocketServer(httpServer, {
      cors: {
        origin: '*',
        methods: ['GET', 'POST'],
        credentials: true
      }
    });

    globalAny._io = io;
    console.log('🔌 Socket.IO Server initialized');

    // Middleware de autenticación
    io.use(async (socket, next) => {
      const token = socket.handshake.auth.token || socket.handshake.headers.token;
      const siteCode = socket.handshake.auth.siteCode || socket.handshake.query.siteCode;
      const siteName = socket.handshake.auth.siteName || socket.handshake.query.siteName;

      if (!token) {
        return next(new Error('Authentication error: Missing token'));
      }

      try {
        const decodedToken = await adminAuth.verifyIdToken(token as string);
        socket.data.uid = decodedToken.uid;
        socket.data.email = decodedToken.email;
        socket.data.siteCode = siteCode;
        socket.data.siteName = siteName;
        next();
      } catch (err) {
        console.error('Socket Auth Error:', err);
        next(new Error('Authentication error: Invalid token'));
      }
    });

    io.on('connection', async (socket) => {
      const { uid, siteCode, siteName } = socket.data;
      console.log(`Client connected: ${uid} - ${siteCode} (${socket.id})`);

      // Manejo de errores de conexión (Evita crasheos por ECONNRESET)
      socket.on('error', (err) => {
        console.error(`Socket error on ${siteCode}:`, err.message);
      });

      if (siteCode) {
        // Unirse al room del sitio para recibir comandos específicos
        socket.join(siteCode);

        try {
          // Buscar usuario en DB para obtener su ID numérico
          const userRecord = await db.query.users.findFirst({
            where: (users, { eq }) => eq(users.uid, uid)
          });

          if (userRecord) {
            // Verificar si ya existe el cliente
            const existingClient = await db.select().from(tarsClients).where(
                and(
                    eq(tarsClients.uid, uid),
                    eq(tarsClients.siteCode, siteCode)
                )
            ).limit(1);

            if (existingClient.length > 0) {
                await db.update(tarsClients)
                    .set({ 
                        isActive: true, 
                        lastConnectedAt: new Date(),
                        siteName: siteName || existingClient[0].siteName
                    })
                    .where(eq(tarsClients.id, existingClient[0].id));
            } else {
                await db.insert(tarsClients).values({
                    userId: userRecord.id,
                    uid: uid,
                    siteCode: siteCode,
                    siteName: siteName || 'Unknown Site',
                    isActive: true,
                    lastConnectedAt: new Date()
                });
            }
          }
        } catch (dbError) {
          console.error('Error updating DB on connection:', dbError);
        }
      }

      socket.on('disconnect', async () => {
        console.log(`Client disconnected: ${siteCode} (${socket.id})`);
        if (siteCode) {
            try {
                await db.update(tarsClients)
                    .set({ isActive: false })
                    .where(and(eq(tarsClients.uid, uid), eq(tarsClients.siteCode, siteCode)));
            } catch (e) {
                console.error('Error updating DB on disconnect:', e);
            }
        }
      });
    });
  });
});
