import { streamText, tool } from 'ai';
import { createOpenAI } from '@ai-sdk/openai';
import { z } from 'zod';
import { db } from '../../utils/db';
import { adminAuth } from '../../utils/firebase';
import { 
  users, farms, sensors, packages, features, packageFeatures, 
  addons, userAddons, apiCredentials, contactInformation, farmContacts, 
  stations, sensorType, davis, soilScouts, userCompany, userTier, campbell, internetWeather, manualSensors, tarsClients
} from '../../database/schema';
import { eq, desc, and, between, sql, like, or } from 'drizzle-orm';

export default defineEventHandler(async (event) => {
  const { messages, dataSource } = await readBody(event);
  const config = useRuntimeConfig();

  // Verificar autenticación
  const authHeader = getHeader(event, 'Authorization');
  if (!authHeader?.startsWith('Bearer ')) {
    throw createError({ statusCode: 401, statusMessage: 'Unauthorized: Missing token' });
  }

  const token = authHeader.split(' ')[1];
  let currentUserId: number;
  let currentUserEmail: string | undefined;
  let currentUserName: string | undefined;

  try {
    const decodedToken = await adminAuth.verifyIdToken(token);
    const firebaseUid = decodedToken.uid;
    currentUserEmail = decodedToken.email;
    // Firebase a veces tiene el nombre en 'name' o no lo tiene si es solo email/pass
    currentUserName = decodedToken.name || decodedToken.email?.split('@')[0] || 'User';

    // Buscar usuario en la base de datos
    const dbUsers = await db.select().from(users).where(eq(users.uid, firebaseUid)).limit(1);
    
    if (dbUsers.length === 0) {
      throw createError({ statusCode: 403, statusMessage: 'User not registered in system' });
    }

    currentUserId = dbUsers[0].id;
  } catch (error: any) {
    console.error('Auth Error:', error);
    throw createError({ 
      statusCode: 401, 
      statusMessage: 'Unauthorized: Invalid token',
      data: error.message 
    });
  }

  console.log('OpenAI Key configured:', !!config.openaiApiKey);

  if (!config.openaiApiKey) {
    throw createError({
      statusCode: 500,
      statusMessage: 'OpenAI API Key is missing in configuration.'
    });
  }

  // Selección de modelo (OpenAI por defecto)
  const openai = createOpenAI({ apiKey: config.openaiApiKey });
  const model = openai('gpt-4o');

  const result = await streamText({
    model,
    messages,
    maxSteps: 5, // Permitir hasta 5 pasos de ida y vuelta (tool calls)
    system: `You are Tars, an expert agronomy and system management assistant for AgTronix.
    Your goal is to help users manage their farms and sensors.
    
    CRITICAL LANGUAGE RULE:
    - You must ALWAYS speak and respond in ENGLISH.
    - Even if the user speaks Spanish or another language, you MUST reply in English.
    - Do not translate your response to the user's language. Keep it in English.
    
    Other Rules:
    1. Be concise and professional.
    2. If asked for data, USE the available tools.
    3. Do not invent data. If the tool returns nothing, say so.
    4. The current user has ID: ${currentUserId}.
    5. The user's name is: ${currentUserName}.
    6. The user's email is: ${currentUserEmail}.
    7. The current date (UTC) is: ${new Date().toISOString()}.
    8. When listing items (Programs, Valves, Sensors, etc.), ALWAYS display their ID along with their Name (e.g., "ID: 101 - Program Name").
    9. AMBIGUITY CHECK: If the user asks to "list sensors" or "show sensors", assume they are referring to the Local/AgTronix system unless specified otherwise.
    10. ALERT ON ISSUES: If a tool returns data indicating a problem (e.g., sqlConnected: false, status: 'error', or 'Disconnected'), you MUST explicitly mention this issue to the user.
    11. DATA SOURCE MODE: The system is currently configured to use LOCAL/SOCKET connection only.
        - Prioritize using Remote/Socket tools.
          * FOR VALVES: Use 'getLocalValves' directly. Do NOT use 'getRemoteSchema'.
          * FOR OTHER DATA: Use 'getRemoteSchema' and 'readRemoteTable'.
        - Do NOT attempt to use ICC API tools as they are currently disabled.
    12. LOCAL DB PROTOCOL (Dynamic Introspection):
        - EXCEPTION: If the user asks about VALVES in Local mode, use 'getLocalValves'.
        - For other entities where no specific tool exists:
        - STEP 1: Call 'getRemoteSchema' to discover the tables, columns, and relationships.
        - STEP 2: Analyze the schema to find the relevant tables for the user's question.
        - STEP 3: Call 'readRemoteTable' to fetch the actual data.
        - NEVER guess table names. Always check the schema first.
        - If you need to join data, perform multiple 'readRemoteTable' calls and join them in your reasoning.`,
    tools: {
      getUserFarms: tool({
        description: 'Get the list of farms belonging to the current user',
        parameters: z.object({}),
        execute: async () => {
          try {
            const userFarms = await db.select().from(farms).where(eq(farms.ownerId, currentUserId));
            return userFarms;
          } catch (error) {
            return { error: 'Error al obtener granjas' };
          }
        },
      }),
      getUserCompany: tool({
        description: 'Get the company information for the current user',
        parameters: z.object({}),
        execute: async () => {
          try {
            const companyInfo = await db.select().from(userCompany).where(eq(userCompany.userId, currentUserId));
            return companyInfo;
          } catch (error) {
            return { error: 'Error retrieving company info' };
          }
        },
      }),
      getUserSubscription: tool({
        description: 'Get the current subscription plan (tier) for the user, including expiration date and status.',
        parameters: z.object({}),
        execute: async () => {
          try {
            // Join user_tier with packages to get the plan name
            const subscription = await db.select({
              planName: packages.name,
              status: userTier.status,
              startDate: userTier.startDate,
              endDate: userTier.endDate,
              tierMode: userTier.tierMode,
              costMonthly: packages.costMonthly,
              costYearly: packages.costYearly
            })
            .from(userTier)
            .innerJoin(packages, eq(userTier.tier, packages.id))
            .where(eq(userTier.owner, currentUserId))
            .orderBy(userTier.endDate); // Get the latest one if multiple exist (logic might need refinement based on business rules)
            
            // Return the last active or future subscription
            return subscription.length > 0 ? subscription[subscription.length - 1] : { message: 'No active subscription found.' };
          } catch (error) {
            return { error: 'Error retrieving subscription info' };
          }
        },
      }),
      getAllPackages: tool({
        description: 'List all available subscription packages with their prices.',
        parameters: z.object({}),
        execute: async () => {
          try {
            return await db.select().from(packages).where(eq(packages.status, 1)); // Assuming status 1 is active
          } catch (error) {
            return { error: 'Error retrieving packages' };
          }
        },
      }),
      getPackageFeatures: tool({
        description: 'Get the list of features included in a specific package (tier).',
        parameters: z.object({
          packageName: z.string().describe('The name of the package to look up (e.g., "Basic", "Pro", "Gold")'),
        }),
        execute: async ({ packageName }) => {
          try {
            // Find package ID first
            const pkg = await db.select().from(packages).where(eq(packages.name, packageName)).limit(1);
            if (pkg.length === 0) return { error: `Package '${packageName}' not found.` };

            const packageId = pkg[0].id;

            // Get features
            const featuresList = await db.select({
              featureName: features.name,
              units: features.units,
              limit: features.totalUnits
            })
            .from(packageFeatures)
            .innerJoin(features, eq(packageFeatures.featureId, features.id))
            .where(eq(packageFeatures.packageId, packageId as number));

            return { package: packageName, features: featuresList };
          } catch (error) {
            return { error: 'Error retrieving package features' };
          }
        },
      }),
      getAllAddons: tool({
        description: 'List all available addons with their prices and details.',
        parameters: z.object({}),
        execute: async () => {
          try {
            // Assuming status 1 is active, similar to packages
            return await db.select().from(addons).where(eq(addons.status, 1));
          } catch (error) {
            return { error: 'Error retrieving addons' };
          }
        },
      }),
      getUserAddons: tool({
        description: 'Get the list of addons subscribed by the current user.',
        parameters: z.object({}),
        execute: async () => {
          try {
            const myAddons = await db.select({
              addonName: addons.name,
              costUsd: addons.costUsd,
              billingPeriod: addons.billingPeriod,
              startDate: userAddons.startDate,
              endDate: userAddons.endDate,
              status: userAddons.status,
              units: addons.units,
              totalUnits: addons.totalUnits
            })
            .from(userAddons)
            .innerJoin(addons, eq(userAddons.addonId, addons.id))
            .where(eq(userAddons.owner, currentUserId));

            return myAddons.length > 0 ? myAddons : { message: 'No active addons found.' };
          } catch (error) {
            return { error: 'Error retrieving user addons' };
          }
        },
      }),
      getRemoteSchema: tool({
        description: 'Get the database schema (tables, columns, relationships) from the remote Local/Electron app. Use this as the FIRST STEP when the user asks for local data, to understand what tables are available.',
        parameters: z.object({
          siteCode: z.string().optional().describe('The specific site code. If not provided, uses the first active site.'),
        }),
        execute: async ({ siteCode }) => {
          try {
            // 1. Obtener sitios activos
            let query = db.select().from(tarsClients).where(and(eq(tarsClients.userId, currentUserId), eq(tarsClients.isActive, true)));
            if (siteCode) {
              query = db.select().from(tarsClients).where(and(eq(tarsClients.userId, currentUserId), eq(tarsClients.siteCode, siteCode), eq(tarsClients.isActive, true)));
            }
            const activeSites = await query;
            if (activeSites.length === 0) return { error: 'No active remote connections found.' };

            const site = activeSites[0]; // Usamos el primero por defecto
            const io = (global as any)._io;
            if (!io) return { error: 'Socket server not initialized.' };

            const roomSockets = await io.in(site.siteCode).fetchSockets();
            if (roomSockets.length === 0) return { error: 'Device not connected (no sockets).' };
            
            const targetSocket = io.sockets.sockets.get(roomSockets[0].id);
            if (!targetSocket) return { error: 'Socket instance not found.' };

            // 2. Enviar comando getSchema
            return await new Promise((resolve) => {
              let resolved = false;
              const timer = setTimeout(() => {
                if (!resolved) {
                    resolved = true;
                    resolve({ error: 'Timeout waiting for schema' });
                }
              }, 10000);

              targetSocket.emit('remote-command', { 
                command: 'getSchema',
                requestId: crypto.randomUUID() 
              }, (arg1: any, arg2: any) => {
                if (resolved) return;
                resolved = true;
                clearTimeout(timer);

                console.log('[getRemoteSchema] Ack received. Args:', arg1, arg2);

                let payload = null;
                if (arg1 && (arg1.data || arg1.success)) {
                    payload = arg1;
                } else if (arg2 && (arg2.data || arg2.success)) {
                    payload = arg2;
                } else {
                    payload = arg1 || arg2;
                }

                if (!payload) {
                     console.error('[getRemoteSchema] Empty response from client:', arg1, arg2);
                     resolve({ error: 'Empty response from remote device. The device received the command but returned no data.' });
                     return;
                }

                resolve(payload.data || payload);
              });
            });
          } catch (error: any) {
            return { error: 'Error fetching remote schema', details: error.message };
          }
        },
      }),
      readRemoteTable: tool({
        description: 'Read data from a specific table in the remote Local/Electron app. You MUST know the table name from "getRemoteSchema" first.',
        parameters: z.object({
          siteCode: z.string().optional(),
          table: z.string().describe('The exact name of the table to read.'),
          columns: z.array(z.string()).optional().describe('List of columns to select. If omitted, selects all (*).'),
          filter: z.record(z.any()).optional().describe('Key-value pairs for filtering (e.g., { "status": 1 }). Equality checks only.'),
          limit: z.number().optional().describe('Max number of rows to return. Default is 50.'),
        }),
        execute: async ({ siteCode, table, columns, filter, limit }) => {
          try {
             // 1. Obtener sitios activos
            let query = db.select().from(tarsClients).where(and(eq(tarsClients.userId, currentUserId), eq(tarsClients.isActive, true)));
            if (siteCode) {
              query = db.select().from(tarsClients).where(and(eq(tarsClients.userId, currentUserId), eq(tarsClients.siteCode, siteCode), eq(tarsClients.isActive, true)));
            }
            const activeSites = await query;
            if (activeSites.length === 0) return { error: 'No active remote connections found.' };

            const site = activeSites[0];
            const io = (global as any)._io;
            if (!io) return { error: 'Socket server not initialized.' };

            const roomSockets = await io.in(site.siteCode).fetchSockets();
            if (roomSockets.length === 0) return { error: 'Device not connected.' };
            
            const targetSocket = io.sockets.sockets.get(roomSockets[0].id);
            if (!targetSocket) return { error: 'Socket instance not found.' };

            // 2. Enviar comando readTable
            return await new Promise((resolve) => {
              let resolved = false;
              const timer = setTimeout(() => {
                if (!resolved) {
                    resolved = true;
                    resolve({ error: 'Timeout waiting for table data' });
                }
              }, 15000);

              targetSocket.emit('remote-command', { 
                command: 'readTable',
                requestId: crypto.randomUUID(),
                params: { table, columns, filter, limit }
              }, (arg1: any, arg2: any) => {
                if (resolved) return;
                resolved = true;
                clearTimeout(timer);

                console.log('[readRemoteTable] Ack received. Args:', arg1, arg2);

                let payload = null;
                if (arg1 && (arg1.data || arg1.success)) {
                    payload = arg1;
                } else if (arg2 && (arg2.data || arg2.success)) {
                    payload = arg2;
                } else {
                    payload = arg1 || arg2;
                }

                if (!payload) {
                     resolve({ error: 'Empty response from remote device' });
                     return;
                }

                resolve(payload.data || payload);
              });
            });
          } catch (error: any) {
            return { error: 'Error reading remote table', details: error.message };
          }
        },
      }),
      getLocalValves: tool({
        description: 'Get valve information from the Local/Electron app. This tool returns the FULL record for valves, including all fields like "Efficiency", "NominalFlow", "StatusBits", etc. Use this for listing valves, getting details, history, or programs of a valve. DO NOT use getRemoteSchema for valves.',
        parameters: z.object({
          siteCode: z.string().optional(),
          mode: z.enum(['list', 'details', 'history', 'programs']).describe('Action to perform: "list" for all valves (returns ALL fields), "details" for specific valve info, "history" for recent activity, "programs" for associated programs.'),
          valveId: z.number().optional().describe('The ID of the valve. Required for "details", "history", and "programs".'),
        }),
        execute: async ({ siteCode, mode, valveId }) => {
          try {
            // 1. Obtener sitios activos
            let query = db.select().from(tarsClients).where(and(eq(tarsClients.userId, currentUserId), eq(tarsClients.isActive, true)));
            if (siteCode) {
              query = db.select().from(tarsClients).where(and(eq(tarsClients.userId, currentUserId), eq(tarsClients.siteCode, siteCode), eq(tarsClients.isActive, true)));
            }
            const activeSites = await query;
            if (activeSites.length === 0) return { error: 'No active remote connections found.' };

            const site = activeSites[0];
            const io = (global as any)._io;
            if (!io) return { error: 'Socket server not initialized.' };

            const roomSockets = await io.in(site.siteCode).fetchSockets();
            if (roomSockets.length === 0) return { error: 'Device not connected.' };
            
            const targetSocket = io.sockets.sockets.get(roomSockets[0].id);
            if (!targetSocket) return { error: 'Socket instance not found.' };

            // Map mode to command
            let command = 'valves:getAll';
            if (mode === 'details') command = 'valves:getById';
            if (mode === 'history') command = 'valves:getHistory';
            if (mode === 'programs') command = 'valves:getPrograms';

            const params: any = {};
            if (valveId) params.id = valveId;

            // 2. Enviar comando
            return await new Promise((resolve) => {
              let resolved = false;
              const timer = setTimeout(() => {
                if (!resolved) {
                    resolved = true;
                    resolve({ error: 'Timeout waiting for valve data' });
                }
              }, 15000);

              targetSocket.emit('remote-command', { 
                command,
                requestId: crypto.randomUUID(),
                params
              }, (arg1: any, arg2: any) => {
                if (resolved) return;
                resolved = true;
                clearTimeout(timer);

                console.log(`[${command}] Ack received. Args:`, arg1, arg2);

                let payload = null;
                if (arg1 && (arg1.data || arg1.success)) {
                    payload = arg1;
                } else if (arg2 && (arg2.data || arg2.success)) {
                    payload = arg2;
                } else {
                    payload = arg1 || arg2;
                }

                if (!payload) {
                     resolve({ error: 'Empty response from remote device' });
                     return;
                }

                resolve(payload.data || payload);
              });
            });
          } catch (error: any) {
            return { error: 'Error fetching local valves', details: error.message };
          }
        },
      }),
      checkRemoteConnection: tool({
        description: 'Check the connection status and latency of the remote farm sites (Electron App). Use this when the user asks to "check connection", "ping site", or verify if the local app is running.',
        parameters: z.object({
          siteCode: z.string().optional().describe('The specific site code to check. If not provided, checks all active sites for the user.'),
        }),
        execute: async ({ siteCode }) => {
          try {
            // 1. Obtener sitios activos del usuario
            let query = db.select().from(tarsClients).where(and(eq(tarsClients.userId, currentUserId), eq(tarsClients.isActive, true)));
            
            if (siteCode) {
              query = db.select().from(tarsClients).where(and(eq(tarsClients.userId, currentUserId), eq(tarsClients.siteCode, siteCode), eq(tarsClients.isActive, true)));
            }

            const activeSites = await query;

            if (activeSites.length === 0) {
              return { status: 'error', message: 'No active remote connections found. Please make sure the desktop app is running and connected.' };
            }

            const io = (global as any)._io;
            if (!io) {
              return { status: 'error', message: 'Socket server is not initialized.' };
            }

            const results = [];

            // 2. Enviar Ping a cada sitio
            for (const site of activeSites) {
              try {
                const roomSockets = await io.in(site.siteCode).fetchSockets();
                console.log(`[Socket] Sending PING to ${site.siteCode}. Sockets in room: ${roomSockets.length}`);
                
                if (roomSockets.length === 0) {
                   results.push({ status: 'error', site: site.siteName, message: 'No active sockets in room despite DB saying active.' });
                   continue;
                }

                // ESTRATEGIA MEJORADA: Usar el primer socket directamente (Unicast)
                const targetSocket = io.sockets.sockets.get(roomSockets[0].id);

                if (!targetSocket) {
                   results.push({ status: 'error', site: site.siteName, message: 'Socket instance not found locally.' });
                   continue;
                }

                const start = Date.now();
                
                const response = await new Promise((resolve) => {
                  let resolved = false;
                  const timer = setTimeout(() => {
                    if (!resolved) {
                        resolved = true;
                        const latency = Date.now() - start;
                        console.error(`[Socket] Timeout from ${site.siteCode}`);
                        resolve({ status: 'timeout', site: site.siteName, message: 'Device did not respond in time', latencyMs: latency });
                    }
                  }, 5000);

                  // Usamos emit estándar con callback manual para evitar problemas con .timeout() wrapper
                  targetSocket.emit('remote-command', { 
                    command: 'ping',
                    requestId: crypto.randomUUID() 
                  }, (arg1: any, arg2: any) => {
                    if (resolved) return;
                    resolved = true;
                    clearTimeout(timer);
                    
                    const latency = Date.now() - start;
                    console.log(`[Socket] Ack received from ${site.siteCode}. Args:`, arg1, arg2);
                    
                    // Detectar payload en arg1 o arg2
                    let rawResponse = null;
                    if (arg1 && (arg1.data || arg1.success)) {
                        rawResponse = arg1;
                    } else if (arg2 && (arg2.data || arg2.success)) {
                        rawResponse = arg2;
                    } else {
                        rawResponse = arg1 || arg2;
                    }
                    
                    const payloadData = rawResponse?.data || rawResponse;

                    resolve({ 
                      status: 'success', 
                      site: site.siteName, 
                      latencyMs: latency,
                      message: payloadData?.message,
                      deviceTimestamp: payloadData?.timestamp,
                      sqlConnected: payloadData?.sqlConnected,
                      sqlStatus: payloadData?.sqlConnected ? 'Connected' : 'Disconnected (Attention Required)',
                      details: payloadData
                    });
                  });
                });
                console.log('-------The response received is:', response);
                results.push(response);
              } catch (e: any) {
                console.error(e);
                results.push({ status: 'error', site: site.siteName, error: e.message });
              }
            }

            return { results };

          } catch (error: any) {
            return { error: 'Error checking remote connection', details: error.message };
          }
        },
      }),
      getUserApiCredentials: tool({
        description: 'Get the API credentials configured for the current user. Use this when the user asks for their API keys, connection details, or third-party integrations.',
        parameters: z.object({}),
        execute: async () => {
          try {
            const credentials = await db.select({
              provider: apiCredentials.provider,
              name: apiCredentials.name,
              status: apiCredentials.status,
              details: apiCredentials.credentials
            })
            .from(apiCredentials)
            .where(eq(apiCredentials.userId, currentUserId));

            return credentials.length > 0 ? credentials : { message: 'No API credentials found.' };
          } catch (error) {
            return { error: 'Error retrieving API credentials' };
          }
        },
      }),
      getDavisLatestMeasure: tool({
        description: 'Get the latest weather measurement from a Davis sensor. ALWAYS execute this tool again if the user asks to "check again", "refresh", or "update", even if you just called it. Use this to answer questions like "current temp at Farm X", "latest weather data", or "last measure in April". If the user asks for "all" sensors, do not provide any arguments. Temperatures are in Fahrenheit.',
        parameters: z.object({
          sensorId: z.number().optional().describe('The numeric ID of the sensor. ONLY use this if the user explicitly provides a number (e.g. "sensor 338"). Do NOT guess or default to 1.'),
          sensorName: z.string().optional().describe('The name of the sensor (e.g. "North Sensor").'),
          farmName: z.string().optional().describe('The name of the farm (e.g. "Farm Op 7"). Use this if the user mentions a farm.'),
          startDate: z.string().optional().describe('Optional start date (YYYY-MM-DD) to filter the search range.'),
          endDate: z.string().optional().describe('Optional end date (YYYY-MM-DD) to filter the search range.'),
        }),
        execute: async ({ sensorId, sensorName, farmName, startDate, endDate }) => {
          try {
            console.log('getDavisLatestMeasure called with:', { sensorId, sensorName, farmName, startDate, endDate });
            let targetSensorIds: number[] = [];

            if (sensorId) {
              // Verify if sensor exists to give better feedback to LLM
              const sensorExists = await db.select().from(sensors).where(eq(sensors.id, sensorId)).limit(1);
              if (sensorExists.length === 0) {
                  return { error: `Sensor with ID ${sensorId} not found in the database. Please verify the ID or search by name.` };
              }
              targetSensorIds.push(sensorId);
            } else if (sensorName) {
              // Try exact match first
              const sensor = await db.select().from(sensors).where(eq(sensors.name, sensorName)).limit(1);
              if (sensor.length > 0) {
                targetSensorIds.push(sensor[0].id);
              } else {
                // Try like match
                const sensorLike = await db.select().from(sensors).where(like(sensors.name, `%${sensorName}%`)).limit(1);
                if (sensorLike.length > 0) {
                    targetSensorIds.push(sensorLike[0].id);
                } else {
                    // Fallback: Check if it's a farm name passed as sensorName
                    const farm = await db.select().from(farms).where(or(eq(farms.name, sensorName), like(farms.name, `%${sensorName}%`))).limit(1);
                    if (farm.length > 0) {
                        console.log(`Found Farm via sensorName fallback: ${farm[0].name} (ID: ${farm[0].id})`);
                        const farmSensors = await db.select({ id: sensors.id })
                            .from(sensors)
                            .innerJoin(stations, eq(sensors.stationId, stations.id))
                            .where(eq(stations.farmId, farm[0].id));
                        targetSensorIds = farmSensors.map(s => s.id);
                    } else {
                        return { error: `Sensor or Farm '${sensorName}' not found.` };
                    }
                }
              }
            } else if (farmName) {
               const farm = await db.select().from(farms).where(or(eq(farms.name, farmName), like(farms.name, `%${farmName}%`))).limit(1);
               if (farm.length === 0) {
                   console.log(`Farm '${farmName}' not found.`);
                   return { error: `Farm '${farmName}' not found.` };
               }
               console.log(`Found Farm: ${farm[0].name} (ID: ${farm[0].id})`);
               
               const farmSensors = await db.select({ id: sensors.id, name: sensors.name, type: sensors.type })
                .from(sensors)
                .innerJoin(stations, eq(sensors.stationId, stations.id))
                .where(eq(stations.farmId, farm[0].id));
               
               console.log(`Found ${farmSensors.length} sensors on this farm:`, farmSensors);
               targetSensorIds = farmSensors.map(s => s.id);
            } else {
              // No args provided: Get ALL sensors for the current user
              console.log('No args provided, fetching all user sensors');
              const userSensors = await db.select({ id: sensors.id })
                .from(sensors)
                .innerJoin(stations, eq(sensors.stationId, stations.id))
                .innerJoin(farms, eq(stations.farmId, farms.id))
                .where(eq(farms.ownerId, currentUserId));
              
              targetSensorIds = userSensors.map(s => s.id);
            }

            if (targetSensorIds.length === 0) {
                return { message: 'No sensors found for the specified target.' };
            }

            console.log(`Found ${targetSensorIds.length} potential sensors. Querying Davis table...`);

            const results = [];
            // Limit to checking the first 20 sensors to avoid timeout if user has hundreds
            const sensorsToCheck = targetSensorIds.slice(0, 20); 

            for (const id of sensorsToCheck) {
              let whereClause = eq(davis.sensorId, id);

              if (startDate && endDate) {
                 const start = new Date(startDate);
                 const end = new Date(endDate);
                 end.setHours(23, 59, 59, 999);
                 whereClause = and(
                    eq(davis.sensorId, id),
                    between(davis.observationTime, start, end)
                 );
              }

              const latest = await db.select()
                .from(davis)
                .where(whereClause)
                .orderBy(desc(davis.observationTime))
                .limit(1);
              
              console.log(`Checking sensor ${id}: Found ${latest.length} rows in Davis table.`);

              if (latest.length > 0) {
                const sensorInfo = await db.select({ name: sensors.name, farmName: farms.name })
                    .from(sensors)
                    .innerJoin(stations, eq(sensors.stationId, stations.id))
                    .innerJoin(farms, eq(stations.farmId, farms.id))
                    .where(eq(sensors.id, id))
                    .limit(1);
                
                results.push({ 
                    sensorId: id, 
                    sensorName: sensorInfo[0]?.name,
                    farmName: sensorInfo[0]?.farmName,
                    data: latest[0] 
                });
              }
            }

            console.log(`Found data for ${results.length} sensors.`);
            return results.length > 0 ? results : { message: 'No Davis data found for the identified sensors. Please check if these are actually Davis sensors.' };
          } catch (error) {
            console.error('Error in getDavisLatestMeasure:', error);
            return { error: 'Error retrieving latest Davis measure' };
          }
        },
      }),
      getDavisHistoricalSummary: tool({
        description: 'Get a historical summary (averages, max, min, totals) of weather data for a specific period. Temperatures are in Fahrenheit.',
        parameters: z.object({
          sensorId: z.number().optional().describe('The ID of the Davis sensor'),
          sensorName: z.string().optional().describe('The name of the Davis sensor'),
          startDate: z.string().describe('Start date in YYYY-MM-DD format'),
          endDate: z.string().describe('End date in YYYY-MM-DD format'),
        }),
        execute: async ({ sensorId, sensorName, startDate, endDate }) => {
          try {
            let targetSensorId = sensorId;

            if (!targetSensorId && sensorName) {
              const sensor = await db.select().from(sensors).where(eq(sensors.name, sensorName)).limit(1);
              if (sensor.length > 0) {
                targetSensorId = sensor[0].id;
              } else {
                return { error: `Sensor '${sensorName}' not found.` };
              }
            }

            if (!targetSensorId) {
              return { error: 'Please provide a sensor ID or sensor Name.' };
            }

            const start = new Date(startDate);
            const end = new Date(endDate);
            end.setHours(23, 59, 59, 999);

            const summary = await db.select({
              avgTemp: sql<number>`AVG(${davis.tempOut})`,
              maxTemp: sql<number>`MAX(${davis.tempOut})`,
              minTemp: sql<number>`MIN(${davis.tempOut})`,
              totalRain: sql<number>`SUM(${davis.rainDayIn})`,
              maxWindSpeed: sql<number>`MAX(${davis.windSpeed})`,
              avgHumidity: sql<number>`AVG(${davis.humOut})`,
              count: sql<number>`COUNT(*)`
            })
            .from(davis)
            .where(and(
              eq(davis.sensorId, targetSensorId),
              between(davis.observationTime, start, end)
            ));

            return summary[0];
          } catch (error) {
            console.error('Error in getDavisHistoricalSummary:', error);
            return { error: 'Error retrieving historical summary' };
          }
        },
      }),
      getDavisTrend: tool({
        description: 'Get weather trends grouped by day, week, or month. Use this for questions like "temperature evolution last week", "monthly rainfall", "daily average humidity". Temperatures are in Fahrenheit.',
        parameters: z.object({
          sensorId: z.number().optional(),
          sensorName: z.string().optional(),
          farmName: z.string().optional(),
          startDate: z.string().describe('Start date in YYYY-MM-DD format'),
          endDate: z.string().describe('End date in YYYY-MM-DD format'),
          interval: z.enum(['day', 'week', 'month']).describe('Grouping interval'),
        }),
        execute: async ({ sensorId, sensorName, farmName, startDate, endDate, interval }) => {
          try {
            let targetSensorId = sensorId;

            if (!targetSensorId) {
                if (sensorName) {
                    const sensor = await db.select().from(sensors).where(eq(sensors.name, sensorName)).limit(1);
                    if (sensor.length > 0) targetSensorId = sensor[0].id;
                } else if (farmName) {
                    const farm = await db.select().from(farms).where(like(farms.name, `%${farmName}%`)).limit(1);
                    if (farm.length > 0) {
                         const farmSensors = await db.select({ id: sensors.id })
                            .from(sensors)
                            .innerJoin(stations, eq(sensors.stationId, stations.id))
                            .where(and(eq(stations.farmId, farm[0].id), eq(stations.sensorType, 3)))
                            .limit(1);
                         if (farmSensors.length > 0) targetSensorId = farmSensors[0].id;
                    }
                }
            }

            if (!targetSensorId) {
              return { error: 'Please provide a valid sensor ID, sensor Name, or Farm Name.' };
            }

            const start = new Date(startDate);
            const end = new Date(endDate);
            end.setHours(23, 59, 59, 999);

            let dateFormat;
            if (interval === 'day') dateFormat = '%Y-%m-%d';
            else if (interval === 'week') dateFormat = '%Y-%u';
            else dateFormat = '%Y-%m';
            
            const timeGroup = sql`DATE_FORMAT(${davis.observationTime}, ${dateFormat})`;

            const trend = await db.select({
              period: timeGroup,
              avgTemp: sql<number>`AVG(${davis.tempOut})`,
              maxTemp: sql<number>`MAX(${davis.tempOut})`,
              minTemp: sql<number>`MIN(${davis.tempOut})`,
              maxRain: sql<number>`MAX(${davis.rainDayIn})`,
              maxWindSpeed: sql<number>`MAX(${davis.windSpeed})`,
              avgHumidity: sql<number>`AVG(${davis.humOut})`,
              count: sql<number>`COUNT(*)`
            })
            .from(davis)
            .where(and(
              eq(davis.sensorId, targetSensorId),
              between(davis.observationTime, start, end)
            ))
            .groupBy(timeGroup)
            .orderBy(timeGroup);

            return trend;
          } catch (error) {
            console.error('Error in getDavisTrend:', error);
            return { error: 'Error retrieving trend data' };
          }
        },
      }),
      getSoilScoutsLatestMeasure: tool({
        description: 'Get the latest measurement from a Soil Scouts sensor. ALWAYS execute this tool again if the user asks to "check again", "refresh", or "update", even if you just called it. Use this for questions about soil moisture, salinity, etc. Temperatures are in Fahrenheit.',
        parameters: z.object({
          sensorId: z.number().optional().describe('The numeric ID of the sensor.'),
          sensorName: z.string().optional().describe('The name of the sensor.'),
          farmName: z.string().optional().describe('The name of the farm.'),
          startDate: z.string().optional().describe('Optional start date (YYYY-MM-DD).'),
          endDate: z.string().optional().describe('Optional end date (YYYY-MM-DD).'),
        }),
        execute: async ({ sensorId, sensorName, farmName, startDate, endDate }) => {
          try {
            console.log('getSoilScoutsLatestMeasure called with:', { sensorId, sensorName, farmName, startDate, endDate });
            let targetSensorIds: number[] = [];

            if (sensorId) {
              const sensorExists = await db.select().from(sensors).where(eq(sensors.id, sensorId)).limit(1);
              if (sensorExists.length === 0) return { error: `Sensor with ID ${sensorId} not found.` };
              targetSensorIds.push(sensorId);
            } else if (sensorName && farmName) {
              // Case: Both sensorName and farmName provided. Find sensor IN that farm.
              const farm = await db.select().from(farms).where(or(eq(farms.name, farmName), like(farms.name, `%${farmName}%`))).limit(1);
              if (farm.length === 0) return { error: `Farm '${farmName}' not found.` };
              
              const sensorsInFarm = await db.select({ id: sensors.id })
                  .from(sensors)
                  .innerJoin(stations, eq(sensors.stationId, stations.id))
                  .where(and(
                      eq(stations.farmId, farm[0].id), 
                      eq(stations.sensorType, 3),
                      or(eq(sensors.name, sensorName), like(sensors.name, `%${sensorName}%`))
                  ));
              
              if (sensorsInFarm.length > 0) {
                  targetSensorIds = sensorsInFarm.map(s => s.id);
              } else {
                  return { error: `Sensor '${sensorName}' not found in farm '${farmName}'.` };
              }
            } else if (sensorName) {
              const sensor = await db.select().from(sensors).where(eq(sensors.name, sensorName)).limit(1);
              if (sensor.length > 0) {
                targetSensorIds.push(sensor[0].id);
              } else {
                const sensorLike = await db.select().from(sensors).where(like(sensors.name, `%${sensorName}%`)).limit(1);
                if (sensorLike.length > 0) {
                    targetSensorIds.push(sensorLike[0].id);
                } else {
                    const farm = await db.select().from(farms).where(or(eq(farms.name, sensorName), like(farms.name, `%${sensorName}%`))).limit(1);
                    if (farm.length > 0) {
                        const farmSensors = await db.select({ id: sensors.id })
                            .from(sensors)
                            .innerJoin(stations, eq(sensors.stationId, stations.id))
                            .where(and(eq(stations.farmId, farm[0].id), eq(stations.sensorType, 3)));
                        targetSensorIds = farmSensors.map(s => s.id);
                    } else {
                        return { error: `Sensor or Farm '${sensorName}' not found.` };
                    }
                }
              }
            } else if (farmName) {
               const farm = await db.select().from(farms).where(or(eq(farms.name, farmName), like(farms.name, `%${farmName}%`))).limit(1);
               if (farm.length === 0) return { error: `Farm '${farmName}' not found.` };
               
               const farmSensors = await db.select({ id: sensors.id })
                .from(sensors)
                .innerJoin(stations, eq(sensors.stationId, stations.id))
                .where(and(eq(stations.farmId, farm[0].id), eq(stations.sensorType, 3)));
               
               targetSensorIds = farmSensors.map(s => s.id);
            } else {
              const userSensors = await db.select({ id: sensors.id })
                .from(sensors)
                .innerJoin(stations, eq(sensors.stationId, stations.id))
                .innerJoin(farms, eq(stations.farmId, farms.id))
                .where(and(eq(farms.ownerId, currentUserId), eq(stations.sensorType, 3)));
              
              targetSensorIds = userSensors.map(s => s.id);
            }

            if (targetSensorIds.length === 0) return { message: 'No Soil Scouts sensors found.' };

            const results = [];
            const sensorsToCheck = targetSensorIds.slice(0, 20); 

            for (const id of sensorsToCheck) {
              let whereClause = eq(soilScouts.sensorId, id);

              if (startDate && endDate) {
                 const start = new Date(startDate);
                 const end = new Date(endDate);
                 end.setHours(23, 59, 59, 999);
                 whereClause = and(
                    eq(soilScouts.sensorId, id),
                    between(soilScouts.observationTime, start, end)
                 );
              }

              const latest = await db.select()
                .from(soilScouts)
                .where(whereClause)
                .orderBy(desc(soilScouts.observationTime))
                .limit(1);
              
              if (latest.length > 0) {
                const sensorInfo = await db.select({ name: sensors.name, farmName: farms.name })
                    .from(sensors)
                    .innerJoin(stations, eq(sensors.stationId, stations.id))
                    .innerJoin(farms, eq(stations.farmId, farms.id))
                    .where(eq(sensors.id, id))
                    .limit(1);
                
                results.push({ 
                    sensorId: id, 
                    sensorName: sensorInfo[0]?.name,
                    farmName: sensorInfo[0]?.farmName,
                    data: latest[0] 
                });
              }
            }

            return results.length > 0 ? results : { message: 'No Soil Scouts data found.' };
          } catch (error) {
            console.error('Error in getSoilScoutsLatestMeasure:', error);
            return { error: 'Error retrieving latest Soil Scouts measure' };
          }
        },
      }),
      getSoilScoutsHistoricalSummary: tool({
        description: 'Get a historical summary (averages, max, min) of Soil Scouts data for a specific period. Temperatures are in Fahrenheit.',
        parameters: z.object({
          sensorId: z.number().optional(),
          sensorName: z.string().optional(),
          startDate: z.string().describe('Start date in YYYY-MM-DD format'),
          endDate: z.string().describe('End date in YYYY-MM-DD format'),
        }),
        execute: async ({ sensorId, sensorName, startDate, endDate }) => {
          try {
            let targetSensorId = sensorId;

            if (!targetSensorId && sensorName) {
              const sensor = await db.select().from(sensors).where(eq(sensors.name, sensorName)).limit(1);
              if (sensor.length > 0) targetSensorId = sensor[0].id;
              else return { error: `Sensor '${sensorName}' not found.` };
            }

            if (!targetSensorId) return { error: 'Please provide a sensor ID or sensor Name.' };

            const start = new Date(startDate);
            const end = new Date(endDate);
            end.setHours(23, 59, 59, 999);

            const summary = await db.select({
              avgMoisture: sql<number>`AVG(${soilScouts.moisture})`,
              avgTemp: sql<number>`AVG(${soilScouts.temperature})`,
              avgConductivity: sql<number>`AVG(${soilScouts.conductivity})`,
              avgSalinity: sql<number>`AVG(${soilScouts.salinity})`,
              count: sql<number>`COUNT(*)`
            })
            .from(soilScouts)
            .where(and(
              eq(soilScouts.sensorId, targetSensorId),
              between(soilScouts.observationTime, start, end)
            ));

            return summary[0];
          } catch (error) {
            console.error('Error in getSoilScoutsHistoricalSummary:', error);
            return { error: 'Error retrieving historical summary' };
          }
        },
      }),
      getSoilScoutsTrend: tool({
        description: 'Get Soil Scouts trends grouped by day, week, or month. Temperatures are in Fahrenheit.',
        parameters: z.object({
          sensorId: z.number().optional(),
          sensorName: z.string().optional(),
          farmName: z.string().optional(),
          startDate: z.string().describe('Start date in YYYY-MM-DD format'),
          endDate: z.string().describe('End date in YYYY-MM-DD format'),
          interval: z.enum(['day', 'week', 'month']).describe('Grouping interval'),
        }),
        execute: async ({ sensorId, sensorName, farmName, startDate, endDate, interval }) => {
          try {
            let targetSensorId = sensorId;

            if (!targetSensorId) {
                if (sensorName && farmName) {
                    const farm = await db.select().from(farms).where(or(eq(farms.name, farmName), like(farms.name, `%${farmName}%`))).limit(1);
                    if (farm.length > 0) {
                         const farmSensors = await db.select({ id: sensors.id })
                            .from(sensors)
                            .innerJoin(stations, eq(sensors.stationId, stations.id))
                            .where(and(eq(stations.farmId, farm[0].id), eq(stations.sensorType, 3)))
                            .limit(1);
                         if (farmSensors.length > 0) targetSensorId = farmSensors[0].id;
                    }
                } else if (sensorName) {
                    const sensor = await db.select().from(sensors).where(eq(sensors.name, sensorName)).limit(1);
                    if (sensor.length > 0) targetSensorId = sensor[0].id;
                } else if (farmName) {
                    const farm = await db.select().from(farms).where(like(farms.name, `%${farmName}%`)).limit(1);
                    if (farm.length > 0) {
                         const farmSensors = await db.select({ id: sensors.id })
                            .from(sensors)
                            .innerJoin(stations, eq(sensors.stationId, stations.id))
                            .where(and(eq(stations.farmId, farm[0].id), eq(stations.sensorType, 3)))
                            .limit(1);
                         if (farmSensors.length > 0) targetSensorId = farmSensors[0].id;
                    }
                }
            }

            if (!targetSensorId) {
              return { error: 'Please provide a valid sensor ID, sensor Name, or Farm Name.' };
            }

            const start = new Date(startDate);
            const end = new Date(endDate);
            end.setHours(23, 59, 59, 999);

            let dateFormat;
            if (interval === 'day') dateFormat = '%Y-%m-%d';
            else if (interval === 'week') dateFormat = '%Y-%u';
            else dateFormat = '%Y-%m';
            
            const timeGroup = sql`DATE_FORMAT(${soilScouts.observationTime}, ${dateFormat})`;

            const trend = await db.select({
              period: timeGroup,
              avgMoisture: sql<number>`AVG(${soilScouts.moisture})`,
              avgTemp: sql<number>`AVG(${soilScouts.temperature})`,
              avgConductivity: sql<number>`AVG(${soilScouts.conductivity})`,
              avgSalinity: sql<number>`AVG(${soilScouts.salinity})`,
              count: sql<number>`COUNT(*)`
            })
            .from(soilScouts)
            .where(and(
              eq(soilScouts.sensorId, targetSensorId),
              between(soilScouts.observationTime, start, end)
            ))
            .groupBy(timeGroup)
            .orderBy(timeGroup);

            return trend;
          } catch (error) {
            console.error('Error in getSoilScoutsTrend:', error);
            return { error: 'Error retrieving trend data' };
          }
        },
      }),
      getCampbellLatestMeasure: tool({
        description: 'Get the latest measurement from a Campbell sensor. ALWAYS execute this tool again if the user asks to "check again", "refresh", or "update", even if you just called it. Use this for questions about soil temperature, VWC, permittivity, etc. Temperatures are in Fahrenheit.',
        parameters: z.object({
          sensorId: z.number().optional().describe('The numeric ID of the sensor.'),
          sensorName: z.string().optional().describe('The name of the sensor.'),
          farmName: z.string().optional().describe('The name of the farm.'),
          startDate: z.string().optional().describe('Optional start date (YYYY-MM-DD).'),
          endDate: z.string().optional().describe('Optional end date (YYYY-MM-DD).'),
        }),
        execute: async ({ sensorId, sensorName, farmName, startDate, endDate }) => {
          try {
            console.log('getCampbellLatestMeasure called with:', { sensorId, sensorName, farmName, startDate, endDate });
            let targetSensorIds: number[] = [];

            if (sensorId) {
              const sensorExists = await db.select().from(sensors).where(eq(sensors.id, sensorId)).limit(1);
              if (sensorExists.length === 0) return { error: `Sensor with ID ${sensorId} not found.` };
              targetSensorIds.push(sensorId);
            } else if (sensorName && farmName) {
              const farm = await db.select().from(farms).where(or(eq(farms.name, farmName), like(farms.name, `%${farmName}%`))).limit(1);
              if (farm.length === 0) return { error: `Farm '${farmName}' not found.` };
              
              const sensorsInFarm = await db.select({ id: sensors.id })
                  .from(sensors)
                  .innerJoin(stations, eq(sensors.stationId, stations.id))
                  .where(and(
                      eq(stations.farmId, farm[0].id), 
                      eq(stations.sensorType, 2),
                      or(eq(sensors.name, sensorName), like(sensors.name, `%${sensorName}%`))
                  ));
              
              if (sensorsInFarm.length > 0) {
                  targetSensorIds = sensorsInFarm.map(s => s.id);
              } else {
                  return { error: `Sensor '${sensorName}' not found in farm '${farmName}'.` };
              }
            } else if (sensorName) {
              const sensor = await db.select().from(sensors).where(eq(sensors.name, sensorName)).limit(1);
              if (sensor.length > 0) {
                targetSensorIds.push(sensor[0].id);
              } else {
                const sensorLike = await db.select().from(sensors).where(like(sensors.name, `%${sensorName}%`)).limit(1);
                if (sensorLike.length > 0) {
                    targetSensorIds.push(sensorLike[0].id);
                } else {
                    const farm = await db.select().from(farms).where(or(eq(farms.name, sensorName), like(farms.name, `%${sensorName}%`))).limit(1);
                    if (farm.length > 0) {
                        const farmSensors = await db.select({ id: sensors.id })
                            .from(sensors)
                            .innerJoin(stations, eq(sensors.stationId, stations.id))
                            .where(and(eq(stations.farmId, farm[0].id), eq(stations.sensorType, 2)));
                        targetSensorIds = farmSensors.map(s => s.id);
                    } else {
                        return { error: `Sensor or Farm '${sensorName}' not found.` };
                    }
                }
              }
            } else if (farmName) {
               const farm = await db.select().from(farms).where(or(eq(farms.name, farmName), like(farms.name, `%${farmName}%`))).limit(1);
               if (farm.length === 0) return { error: `Farm '${farmName}' not found.` };
               
               const farmSensors = await db.select({ id: sensors.id })
                .from(sensors)
                .innerJoin(stations, eq(sensors.stationId, stations.id))
                .where(and(eq(stations.farmId, farm[0].id), eq(stations.sensorType, 2)));
               
               targetSensorIds = farmSensors.map(s => s.id);
            } else {
              const userSensors = await db.select({ id: sensors.id })
                .from(sensors)
                .innerJoin(stations, eq(sensors.stationId, stations.id))
                .innerJoin(farms, eq(stations.farmId, farms.id))
                .where(and(eq(farms.ownerId, currentUserId), eq(stations.sensorType, 2)));
              
              targetSensorIds = userSensors.map(s => s.id);
            }

            if (targetSensorIds.length === 0) return { message: 'No Campbell sensors found.' };

            const results = [];
            const sensorsToCheck = targetSensorIds.slice(0, 20); 

            for (const id of sensorsToCheck) {
              let whereClause = eq(campbell.sensorId, id);

              if (startDate && endDate) {
                 const start = new Date(startDate);
                 const end = new Date(endDate);
                 end.setHours(23, 59, 59, 999);
                 whereClause = and(
                    eq(campbell.sensorId, id),
                    between(campbell.observationTime, start, end)
                 );
              }

              const latest = await db.select()
                .from(campbell)
                .where(whereClause)
                .orderBy(desc(campbell.observationTime))
                .limit(1);
              
              if (latest.length > 0) {
                const sensorInfo = await db.select({ name: sensors.name, farmName: farms.name })
                    .from(sensors)
                    .innerJoin(stations, eq(sensors.stationId, stations.id))
                    .innerJoin(farms, eq(stations.farmId, farms.id))
                    .where(eq(sensors.id, id))
                    .limit(1);
                
                results.push({ 
                    sensorId: id, 
                    sensorName: sensorInfo[0]?.name,
                    farmName: sensorInfo[0]?.farmName,
                    data: latest[0] 
                });
              }
            }

            return results.length > 0 ? results : { message: 'No Campbell data found.' };
          } catch (error) {
            console.error('Error in getCampbellLatestMeasure:', error);
            return { error: 'Error retrieving latest Campbell measure' };
          }
        },
      }),
      getCampbellHistoricalSummary: tool({
        description: 'Get a historical summary (averages, max, min) of Campbell data for a specific period. Temperatures are in Fahrenheit.',
        parameters: z.object({
          sensorId: z.number().optional(),
          sensorName: z.string().optional(),
          startDate: z.string().describe('Start date in YYYY-MM-DD format'),
          endDate: z.string().describe('End date in YYYY-MM-DD format'),
        }),
        execute: async ({ sensorId, sensorName, startDate, endDate }) => {
          try {
            let targetSensorId = sensorId;

            if (!targetSensorId && sensorName) {
              const sensor = await db.select().from(sensors).where(eq(sensors.name, sensorName)).limit(1);
              if (sensor.length > 0) targetSensorId = sensor[0].id;
              else return { error: `Sensor '${sensorName}' not found.` };
            }

            if (!targetSensorId) return { error: 'Please provide a sensor ID or sensor Name.' };

            const start = new Date(startDate);
            const end = new Date(endDate);
            end.setHours(23, 59, 59, 999);

            const summary = await db.select({
              avgVwc: sql<number>`AVG(${campbell.vwc})`,
              avgSoilTemp: sql<number>`AVG(${campbell.soilTemp})`,
              avgPermittivity: sql<number>`AVG(${campbell.permittivity})`,
              avgConductivity: sql<number>`AVG(${campbell.conductivity})`,
              avgAirTemp: sql<number>`AVG(${campbell.airTempV})`,
              count: sql<number>`COUNT(*)`
            })
            .from(campbell)
            .where(and(
              eq(campbell.sensorId, targetSensorId),
              between(campbell.observationTime, start, end)
            ));

            return summary[0];
          } catch (error) {
            console.error('Error in getCampbellHistoricalSummary:', error);
            return { error: 'Error retrieving historical summary' };
          }
        },
      }),
      getCampbellTrend: tool({
        description: 'Get Campbell trends grouped by day, week, or month. Temperatures are in Fahrenheit.',
        parameters: z.object({
          sensorId: z.number().optional(),
          sensorName: z.string().optional(),
          farmName: z.string().optional(),
          startDate: z.string().describe('Start date in YYYY-MM-DD format'),
          endDate: z.string().describe('End date in YYYY-MM-DD format'),
          interval: z.enum(['day', 'week', 'month']).describe('Grouping interval'),
        }),
        execute: async ({ sensorId, sensorName, farmName, startDate, endDate, interval }) => {
          try {
            let targetSensorId = sensorId;

            if (!targetSensorId) {
                if (sensorName && farmName) {
                    const farm = await db.select().from(farms).where(or(eq(farms.name, farmName), like(farms.name, `%${farmName}%`))).limit(1);
                    if (farm.length > 0) {
                        const sensorsInFarm = await db.select({ id: sensors.id })
                            .from(sensors)
                            .innerJoin(stations, eq(sensors.stationId, stations.id))
                            .where(and(eq(stations.farmId, farm[0].id), eq(stations.sensorType, 2)))
                            .limit(1);
                        if (sensorsInFarm.length > 0) targetSensorId = sensorsInFarm[0].id;
                    }
                } else if (sensorName) {
                    const sensor = await db.select().from(sensors).where(eq(sensors.name, sensorName)).limit(1);
                    if (sensor.length > 0) targetSensorId = sensor[0].id;
                } else if (farmName) {
                    const farm = await db.select().from(farms).where(like(farms.name, `%${farmName}%`)).limit(1);
                    if (farm.length > 0) {
                         const farmSensors = await db.select({ id: sensors.id })
                            .from(sensors)
                            .innerJoin(stations, eq(sensors.stationId, stations.id))
                            .where(and(eq(stations.farmId, farm[0].id), eq(stations.sensorType, 2)))
                            .limit(1);
                         if (farmSensors.length > 0) targetSensorId = farmSensors[0].id;
                    }
                }
            }

            if (!targetSensorId) {
              return { error: 'Please provide a valid sensor ID, sensor Name, or Farm Name.' };
            }

            const start = new Date(startDate);
            const end = new Date(endDate);
            end.setHours(23, 59, 59, 999);

            let dateFormat;
            if (interval === 'day') dateFormat = '%Y-%m-%d';
            else if (interval === 'week') dateFormat = '%Y-%u';
            else dateFormat = '%Y-%m';
            
            const timeGroup = sql`DATE_FORMAT(${campbell.observationTime}, ${dateFormat})`;

            const trend = await db.select({
              period: timeGroup,
              avgVwc: sql<number>`AVG(${campbell.vwc})`,
              avgSoilTemp: sql<number>`AVG(${campbell.soilTemp})`,
              avgPermittivity: sql<number>`AVG(${campbell.permittivity})`,
              avgConductivity: sql<number>`AVG(${campbell.conductivity})`,
              avgAirTemp: sql<number>`AVG(${campbell.airTempV})`,
              count: sql<number>`COUNT(*)`
            })
            .from(campbell)
            .where(and(
              eq(campbell.sensorId, targetSensorId),
              between(campbell.observationTime, start, end)
            ))
            .groupBy(timeGroup)
            .orderBy(timeGroup);

            return trend;
          } catch (error) {
            console.error('Error in getCampbellTrend:', error);
            return { error: 'Error retrieving trend data' };
          }
        },
      }),
      getInternetWeatherLatestMeasure: tool({
        description: 'Get the latest weather data from an Internet Weather sensor (virtual sensor). ALWAYS execute this tool again if the user asks to "check again", "refresh", or "update". Use this for questions about forecast-like data, UV index, cloud cover, etc. Temperatures are in Fahrenheit. IMPORTANT: If the "hasThunder" field in the data is 1, you MUST include a lightning emoji (⚡) in your response to indicate a thunderstorm.',
        parameters: z.object({
          sensorId: z.number().optional().describe('The numeric ID of the sensor.'),
          sensorName: z.string().optional().describe('The name of the sensor.'),
          farmName: z.string().optional().describe('The name of the farm.'),
          startDate: z.string().optional().describe('Optional start date (YYYY-MM-DD).'),
          endDate: z.string().optional().describe('Optional end date (YYYY-MM-DD).'),
        }),
        execute: async ({ sensorId, sensorName, farmName, startDate, endDate }) => {
          try {
            console.log('getInternetWeatherLatestMeasure called with:', { sensorId, sensorName, farmName, startDate, endDate });
            let targetSensorIds: number[] = [];

            if (sensorId) {
              const sensorExists = await db.select().from(sensors).where(eq(sensors.id, sensorId)).limit(1);
              if (sensorExists.length === 0) return { error: `Sensor with ID ${sensorId} not found.` };
              targetSensorIds.push(sensorId);
            } else if (sensorName && farmName) {
              const farm = await db.select().from(farms).where(or(eq(farms.name, farmName), like(farms.name, `%${farmName}%`))).limit(1);
              if (farm.length === 0) return { error: `Farm '${farmName}' not found.` };
              
              const sensorsInFarm = await db.select({ id: sensors.id })
                  .from(sensors)
                  .innerJoin(stations, eq(sensors.stationId, stations.id))
                  .where(and(
                      eq(stations.farmId, farm[0].id), 
                      eq(stations.sensorType, 4),
                      or(eq(sensors.name, sensorName), like(sensors.name, `%${sensorName}%`))
                  ));
              
              if (sensorsInFarm.length > 0) {
                  targetSensorIds = sensorsInFarm.map(s => s.id);
              } else {
                  return { error: `Sensor '${sensorName}' not found in farm '${farmName}'.` };
              }
            } else if (sensorName) {
              const sensor = await db.select().from(sensors).where(eq(sensors.name, sensorName)).limit(1);
              if (sensor.length > 0) {
                targetSensorIds.push(sensor[0].id);
              } else {
                const sensorLike = await db.select().from(sensors).where(like(sensors.name, `%${sensorName}%`)).limit(1);
                if (sensorLike.length > 0) {
                    targetSensorIds.push(sensorLike[0].id);
                } else {
                    const farm = await db.select().from(farms).where(or(eq(farms.name, sensorName), like(farms.name, `%${sensorName}%`))).limit(1);
                    if (farm.length > 0) {
                        const farmSensors = await db.select({ id: sensors.id })
                            .from(sensors)
                            .innerJoin(stations, eq(sensors.stationId, stations.id))
                            .where(and(eq(stations.farmId, farm[0].id), eq(stations.sensorType, 4)));
                        targetSensorIds = farmSensors.map(s => s.id);
                    } else {
                        return { error: `Sensor or Farm '${sensorName}' not found.` };
                    }
                }
              }
            } else if (farmName) {
               const farm = await db.select().from(farms).where(or(eq(farms.name, farmName), like(farms.name, `%${farmName}%`))).limit(1);
               if (farm.length === 0) return { error: `Farm '${farmName}' not found.` };
               
               const farmSensors = await db.select({ id: sensors.id })
                .from(sensors)
                .innerJoin(stations, eq(sensors.stationId, stations.id))
                .where(and(eq(stations.farmId, farm[0].id), eq(stations.sensorType, 4)));
               
               targetSensorIds = farmSensors.map(s => s.id);
            } else {
              const userSensors = await db.select({ id: sensors.id })
                .from(sensors)
                .innerJoin(stations, eq(sensors.stationId, stations.id))
                .innerJoin(farms, eq(stations.farmId, farms.id))
                .where(and(eq(farms.ownerId, currentUserId), eq(stations.sensorType, 4)));
              
              targetSensorIds = userSensors.map(s => s.id);
            }

            if (targetSensorIds.length === 0) return { message: 'No Internet Weather sensors found.' };

            const results = [];
            const sensorsToCheck = targetSensorIds.slice(0, 20); 

            for (const id of sensorsToCheck) {
              let whereClause = eq(internetWeather.sensorId, id);

              if (startDate && endDate) {
                 const start = new Date(startDate);
                 const end = new Date(endDate);
                 end.setHours(23, 59, 59, 999);
                 whereClause = and(
                    eq(internetWeather.sensorId, id),
                    between(internetWeather.observationTime, start, end)
                 );
              }

              const latest = await db.select()
                .from(internetWeather)
                .where(whereClause)
                .orderBy(desc(internetWeather.observationTime))
                .limit(1);
              
              if (latest.length > 0) {
                const sensorInfo = await db.select({ name: sensors.name, farmName: farms.name, config: sensors.config })
                    .from(sensors)
                    .innerJoin(stations, eq(sensors.stationId, stations.id))
                    .innerJoin(farms, eq(stations.farmId, farms.id))
                    .where(eq(sensors.id, id))
                    .limit(1);
                
                // Exclude heatIndex as requested
                const { heatIndex, ...weatherData } = latest[0];

                results.push({ 
                    sensorId: id, 
                    sensorName: sensorInfo[0]?.name,
                    farmName: sensorInfo[0]?.farmName,
                    sensorConfig: sensorInfo[0]?.config,
                    data: weatherData 
                });
              }
            }

            return results.length > 0 ? results : { message: 'No Internet Weather data found.' };
          } catch (error) {
            console.error('Error in getInternetWeatherLatestMeasure:', error);
            return { error: 'Error retrieving latest Internet Weather measure' };
          }
        },
      }),
      getInternetWeatherHistoricalSummary: tool({
        description: 'Get a historical summary (averages, max, min) of Internet Weather data. Temperatures are in Fahrenheit.',
        parameters: z.object({
          sensorId: z.number().optional(),
          sensorName: z.string().optional(),
          startDate: z.string().describe('Start date in YYYY-MM-DD format'),
          endDate: z.string().describe('End date in YYYY-MM-DD format'),
        }),
        execute: async ({ sensorId, sensorName, startDate, endDate }) => {
          try {
            let targetSensorId = sensorId;

            if (!targetSensorId && sensorName) {
              const sensor = await db.select().from(sensors).where(eq(sensors.name, sensorName)).limit(1);
              if (sensor.length > 0) targetSensorId = sensor[0].id;
              else return { error: `Sensor '${sensorName}' not found.` };
            }

            if (!targetSensorId) return { error: 'Please provide a sensor ID or sensor Name.' };

            const start = new Date(startDate);
            const end = new Date(endDate);
            end.setHours(23, 59, 59, 999);

            const summary = await db.select({
              avgTemp: sql<number>`AVG(${internetWeather.temperature})`,
              avgHumidity: sql<number>`AVG(${internetWeather.humidity})`,
              avgWindSpeed: sql<number>`AVG(${internetWeather.windSpeed})`,
              avgPrecipProb: sql<number>`AVG(${internetWeather.precipitationProbability})`,
              avgUvIndex: sql<number>`AVG(${internetWeather.uvIndex})`,
              count: sql<number>`COUNT(*)`
            })
            .from(internetWeather)
            .where(and(
              eq(internetWeather.sensorId, targetSensorId),
              between(internetWeather.observationTime, start, end)
            ));

            return summary[0];
          } catch (error) {
            console.error('Error in getInternetWeatherHistoricalSummary:', error);
            return { error: 'Error retrieving historical summary' };
          }
        },
      }),
      getInternetWeatherTrend: tool({
        description: 'Get Internet Weather trends grouped by day, week, or month. Temperatures are in Fahrenheit.',
        parameters: z.object({
          sensorId: z.number().optional(),
          sensorName: z.string().optional(),
          farmName: z.string().optional(),
          startDate: z.string().describe('Start date in YYYY-MM-DD format'),
          endDate: z.string().describe('End date in YYYY-MM-DD format'),
          interval: z.enum(['day', 'week', 'month']).describe('Grouping interval'),
        }),
        execute: async ({ sensorId, sensorName, farmName, startDate, endDate, interval }) => {
          try {
            let targetSensorId = sensorId;

            if (!targetSensorId) {
                if (sensorName && farmName) {
                    const farm = await db.select().from(farms).where(or(eq(farms.name, farmName), like(farms.name, `%${farmName}%`))).limit(1);
                    if (farm.length > 0) {
                        const sensorsInFarm = await db.select({ id: sensors.id })
                            .from(sensors)
                            .innerJoin(stations, eq(sensors.stationId, stations.id))
                            .where(and(eq(stations.farmId, farm[0].id), eq(stations.sensorType, 4)))
                            .limit(1);
                        if (sensorsInFarm.length > 0) targetSensorId = sensorsInFarm[0].id;
                    }
                } else if (sensorName) {
                    const sensor = await db.select().from(sensors).where(eq(sensors.name, sensorName)).limit(1);
                    if (sensor.length > 0) targetSensorId = sensor[0].id;
                } else if (farmName) {
                    const farm = await db.select().from(farms).where(like(farms.name, `%${farmName}%`)).limit(1);
                    if (farm.length > 0) {
                         const farmSensors = await db.select({ id: sensors.id })
                            .from(sensors)
                            .innerJoin(stations, eq(sensors.stationId, stations.id))
                            .where(and(eq(stations.farmId, farm[0].id), eq(stations.sensorType, 4)))
                            .limit(1);
                         if (farmSensors.length > 0) targetSensorId = farmSensors[0].id;
                    }
                }
            }

            if (!targetSensorId) {
              return { error: 'Please provide a valid sensor ID, sensor Name, or Farm Name.' };
            }

            const start = new Date(startDate);
            const end = new Date(endDate);
            end.setHours(23, 59, 59, 999);

            let dateFormat;
            if (interval === 'day') dateFormat = '%Y-%m-%d';
            else if (interval === 'week') dateFormat = '%Y-%u';
            else dateFormat = '%Y-%m';
            
            const timeGroup = sql`DATE_FORMAT(${internetWeather.observationTime}, ${dateFormat})`;

            const trend = await db.select({
              period: timeGroup,
              avgTemp: sql<number>`AVG(${internetWeather.temperature})`,
              avgHumidity: sql<number>`AVG(${internetWeather.humidity})`,
              avgWindSpeed: sql<number>`AVG(${internetWeather.windSpeed})`,
              avgPrecipProb: sql<number>`AVG(${internetWeather.precipitationProbability})`,
              avgUvIndex: sql<number>`AVG(${internetWeather.uvIndex})`,
              count: sql<number>`COUNT(*)`
            })
            .from(internetWeather)
            .where(and(
              eq(internetWeather.sensorId, targetSensorId),
              between(internetWeather.observationTime, start, end)
            ))
            .groupBy(timeGroup)
            .orderBy(timeGroup);

            return trend;
          } catch (error) {
            console.error('Error in getInternetWeatherTrend:', error);
            return { error: 'Error retrieving trend data' };
          }
        },
      }),
      getFarmSensors: tool({
        description: 'Get sensors for a specific farm. You can provide the farm ID or the farm Name.',
        parameters: z.object({
          farmId: z.number().optional().describe('The farm ID'),
          farmName: z.string().optional().describe('The name of the farm'),
        }),
        execute: async ({ farmId, farmName }) => {
          try {
            let targetFarmId = farmId;

            if (!targetFarmId && farmName) {
              const farm = await db.select().from(farms).where(eq(farms.name, farmName)).limit(1);
              if (farm.length > 0) {
                targetFarmId = farm[0].id;
              } else {
                return { error: `Farm '${farmName}' not found.` };
              }
            }

            if (!targetFarmId) {
              return { error: 'Please provide a farm ID or farm Name.' };
            }

            const results = await db.select({
              sensorId: sensors.id,
              sensorName: sensors.name,
              sensorStatus: sensors.status,
              sensorConfig: sensors.config,
              stationName: stations.name,
              stationLocation: stations.location,
              stationType: sensorType.name,
              stationConfig: stations.config,
              farmName: farms.name
            })
            .from(sensors)
            .innerJoin(stations, eq(sensors.stationId, stations.id))
            .innerJoin(farms, eq(stations.farmId, farms.id))
            .leftJoin(sensorType, eq(stations.sensorType, sensorType.id))
            .where(eq(farms.id, targetFarmId));

            return results.length > 0 ? results : { message: 'No sensors found for this farm.' };
          } catch (error) {
            console.error('Error in getFarmSensors:', error);
            return { error: 'Error retrieving farm sensors' };
          }
        },
      }),
      getFarmDetails: tool({
        description: 'Get detailed information about a specific farm, including its package (tier), stations, and contacts.',
        parameters: z.object({
          farmName: z.string().describe('The name of the farm to look up'),
        }),
        execute: async ({ farmName }) => {
          try {
            // 1. Get Farm Basic Info + Package Name
            const farmInfo = await db.select({
              id: farms.id,
              name: farms.name,
              storagePath: farms.storagePath,
              packageName: packages.name,
              limits: {
                davisAvailable: farms.davis,
                campbellAvailable: farms.campbell,
                internetAvailable: farms.internet,
                manualAvailable: farms.manual,
                historyDays: farms.history,
                scoutStationsAvailable: farms.scoutStation,
                scoutsAvailable: farms.scouts,
                sampleTimeMinutes: farms.sampleTime,
                davisNodesAvailable: farms.davisNodes
              }
            })
            .from(farms)
            .leftJoin(packages, eq(farms.tierId, packages.id)) // Using tierId (mapped to triedId in schema)
            .where(eq(farms.name, farmName))
            .limit(1);

            if (farmInfo.length === 0) return { error: `Farm '${farmName}' not found.` };
            const farm = farmInfo[0];

            // 2. Get Stations in this Farm
            const farmStations = await db.select({
              id: stations.id,
              name: stations.name,
              location: stations.location,
              lat: stations.latitude,
              lon: stations.longitude
            })
            .from(stations)
            .where(eq(stations.farmId, farm.id));

            // 3. Get Contacts for this Farm
            const contacts = await db.select({
              name: contactInformation.contactName,
              role: farmContacts.roleType,
              phone: contactInformation.phone,
              email: contactInformation.email
            })
            .from(farmContacts)
            .innerJoin(contactInformation, eq(farmContacts.contactId, contactInformation.id))
            .where(eq(farmContacts.farmId, farm.id));

            return {
              farm: farm,
              stations: farmStations,
              contacts: contacts
            };
          } catch (error) {
            return { error: 'Error retrieving farm details' };
          }
        },
      }),
      getStationInfo: tool({
        description: 'Get detailed info about a station, including its sensors and configuration.',
        parameters: z.object({
          stationName: z.string().describe('The name of the station'),
        }),
        execute: async ({ stationName }) => {
          try {
            const station = await db.select().from(stations).where(eq(stations.name, stationName)).limit(1);
            if (station.length === 0) return { error: `Station '${stationName}' not found.` };
            
            const stationId = station[0].id;

            // Get Sensors attached to this station
            const stationSensors = await db.select({
              id: sensors.id,
              name: sensors.name,
              status: sensors.status,
              type: sensorType.name
            })
            .from(sensors)
            .leftJoin(sensorType, eq(sensors.type, sensorType.id))
            .where(eq(sensors.stationId, stationId));

            return {
              station: station[0],
              sensors: stationSensors
            };
          } catch (error) {
            return { error: 'Error retrieving station info' };
          }
        },
      }),
      getSensorTypes: tool({
        description: 'List all types of sensors supported by the system.',
        parameters: z.object({}),
        execute: async () => {
          try {
            return await db.select().from(sensorType);
          } catch (error) {
            return { error: 'Error retrieving sensor types' };
          }
        },
      }),
      getAllSensors: tool({
        description: 'List all sensors belonging to the user across all farms.',
        parameters: z.object({}),
        execute: async () => {
          try {
            // Complex join: User -> Farms -> Stations -> Sensors
            // Note: This assumes we want ALL sensors. 
            // Optimization: We can filter by user ownership if needed, but for now let's list all linked to user's farms.
            
            const allSensors = await db.select({
              sensorName: sensors.name,
              status: sensors.status,
              sensorConfig: sensors.config,
              stationName: stations.name,
              stationConfig: stations.config,
              farmName: farms.name,
              type: sensorType.name
            })
            .from(sensors)
            .innerJoin(stations, eq(sensors.stationId, stations.id))
            .innerJoin(farms, eq(stations.farmId, farms.id))
            .leftJoin(sensorType, eq(sensors.type, sensorType.id))
            .where(eq(farms.ownerId, currentUserId));

            return allSensors;
          } catch (error) {
            return { error: 'Error retrieving all sensors' };
          }
        },
      }),
      getManualLatestMeasure: tool({
        description: 'Get the latest manual measurement from a Manual sensor. ALWAYS execute this tool again if the user asks to "check again", "refresh", or "update". Use this for questions about manual readings entered by users.',
        parameters: z.object({
          sensorId: z.number().optional().describe('The numeric ID of the sensor.'),
          sensorName: z.string().optional().describe('The name of the sensor.'),
          farmName: z.string().optional().describe('The name of the farm.'),
          startDate: z.string().optional().describe('Optional start date (YYYY-MM-DD).'),
          endDate: z.string().optional().describe('Optional end date (YYYY-MM-DD).'),
        }),
        execute: async ({ sensorId, sensorName, farmName, startDate, endDate }) => {
          try {
            console.log('getManualLatestMeasure called with:', { sensorId, sensorName, farmName, startDate, endDate });
            let targetSensorIds: number[] = [];

            if (sensorId) {
              const sensorExists = await db.select().from(sensors).where(eq(sensors.id, sensorId)).limit(1);
              if (sensorExists.length === 0) return { error: `Sensor with ID ${sensorId} not found.` };
              targetSensorIds.push(sensorId);
            } else if (sensorName && farmName) {
              const farm = await db.select().from(farms).where(or(eq(farms.name, farmName), like(farms.name, `%${farmName}%`))).limit(1);
              if (farm.length === 0) return { error: `Farm '${farmName}' not found.` };
              
              const sensorsInFarm = await db.select({ id: sensors.id })
                  .from(sensors)
                  .innerJoin(stations, eq(sensors.stationId, stations.id))
                  .where(and(
                      eq(stations.farmId, farm[0].id), 
                      eq(stations.sensorType, 5),
                      or(eq(sensors.name, sensorName), like(sensors.name, `%${sensorName}%`))
                  ));
              
              if (sensorsInFarm.length > 0) {
                  targetSensorIds = sensorsInFarm.map(s => s.id);
              } else {
                  return { error: `Sensor '${sensorName}' not found in farm '${farmName}'.` };
              }
            } else if (sensorName) {
              const sensor = await db.select().from(sensors).where(eq(sensors.name, sensorName)).limit(1);
              if (sensor.length > 0) {
                targetSensorIds.push(sensor[0].id);
              } else {
                const sensorLike = await db.select().from(sensors).where(like(sensors.name, `%${sensorName}%`)).limit(1);
                if (sensorLike.length > 0) {
                    targetSensorIds.push(sensorLike[0].id);
                } else {
                    const farm = await db.select().from(farms).where(or(eq(farms.name, sensorName), like(farms.name, `%${sensorName}%`))).limit(1);
                    if (farm.length > 0) {
                        const farmSensors = await db.select({ id: sensors.id })
                            .from(sensors)
                            .innerJoin(stations, eq(sensors.stationId, stations.id))
                            .where(and(eq(stations.farmId, farm[0].id), eq(stations.sensorType, 5)));
                        targetSensorIds = farmSensors.map(s => s.id);
                    } else {
                        return { error: `Sensor or Farm '${sensorName}' not found.` };
                    }
                }
              }
            } else if (farmName) {
               const farm = await db.select().from(farms).where(or(eq(farms.name, farmName), like(farms.name, `%${farmName}%`))).limit(1);
               if (farm.length === 0) return { error: `Farm '${farmName}' not found.` };
               
               const farmSensors = await db.select({ id: sensors.id })
                .from(sensors)
                .innerJoin(stations, eq(sensors.stationId, stations.id))
                .where(and(eq(stations.farmId, farm[0].id), eq(stations.sensorType, 5)));
               
               targetSensorIds = farmSensors.map(s => s.id);
            } else {
              const userSensors = await db.select({ id: sensors.id })
                .from(sensors)
                .innerJoin(stations, eq(sensors.stationId, stations.id))
                .innerJoin(farms, eq(stations.farmId, farms.id))
                .where(and(eq(farms.ownerId, currentUserId), eq(stations.sensorType, 5)));
              
              targetSensorIds = userSensors.map(s => s.id);
            }

            if (targetSensorIds.length === 0) return { message: 'No Manual sensors found.' };

            const results = [];
            const sensorsToCheck = targetSensorIds.slice(0, 20); 

            for (const id of sensorsToCheck) {
              let whereClause = eq(manualSensors.sensorId, id);

              if (startDate && endDate) {
                 const start = new Date(startDate);
                 const end = new Date(endDate);
                 end.setHours(23, 59, 59, 999);
                 whereClause = and(
                    eq(manualSensors.sensorId, id),
                    between(manualSensors.observationTime, start, end)
                 );
              }

              const latest = await db.select()
                .from(manualSensors)
                .where(whereClause)
                .orderBy(desc(manualSensors.observationTime))
                .limit(1);
              
              if (latest.length > 0) {
                const sensorInfo = await db.select({ name: sensors.name, farmName: farms.name, config: sensors.config })
                    .from(sensors)
                    .innerJoin(stations, eq(sensors.stationId, stations.id))
                    .innerJoin(farms, eq(stations.farmId, farms.id))
                    .where(eq(sensors.id, id))
                    .limit(1);
                
                results.push({ 
                    sensorId: id, 
                    sensorName: sensorInfo[0]?.name,
                    farmName: sensorInfo[0]?.farmName,
                    sensorConfig: sensorInfo[0]?.config,
                    data: latest[0] 
                });
              }
            }

            return results.length > 0 ? results : { message: 'No Manual data found.' };
          } catch (error) {
            console.error('Error in getManualLatestMeasure:', error);
            return { error: 'Error retrieving latest Manual measure' };
          }
        },
      }),
      getManualHistoricalSummary: tool({
        description: 'Get a historical summary (averages, max, min) of Manual data.',
        parameters: z.object({
          sensorId: z.number().optional(),
          sensorName: z.string().optional(),
          startDate: z.string().describe('Start date in YYYY-MM-DD format'),
          endDate: z.string().describe('End date in YYYY-MM-DD format'),
        }),
        execute: async ({ sensorId, sensorName, startDate, endDate }) => {
          try {
            let targetSensorId = sensorId;

            if (!targetSensorId && sensorName) {
              const sensor = await db.select().from(sensors).where(eq(sensors.name, sensorName)).limit(1);
              if (sensor.length > 0) targetSensorId = sensor[0].id;
              else return { error: `Sensor '${sensorName}' not found.` };
            }

            if (!targetSensorId) return { error: 'Please provide a sensor ID or sensor Name.' };

            const start = new Date(startDate);
            const end = new Date(endDate);
            end.setHours(23, 59, 59, 999);

            const summary = await db.select({
              avgValue: sql<number>`AVG(${manualSensors.manualValue})`,
              count: sql<number>`COUNT(*)`
            })
            .from(manualSensors)
            .where(and(
              eq(manualSensors.sensorId, targetSensorId),
              between(manualSensors.observationTime, start, end)
            ));

            return summary[0];
          } catch (error) {
            console.error('Error in getManualHistoricalSummary:', error);
            return { error: 'Error retrieving historical summary' };
          }
        },
      }),
      getManualTrend: tool({
        description: 'Get Manual trends grouped by day, week, or month.',
        parameters: z.object({
          sensorId: z.number().optional(),
          sensorName: z.string().optional(),
          farmName: z.string().optional(),
          startDate: z.string().describe('Start date in YYYY-MM-DD format'),
          endDate: z.string().describe('End date in YYYY-MM-DD format'),
          interval: z.enum(['day', 'week', 'month']).describe('Grouping interval'),
        }),
        execute: async ({ sensorId, sensorName, farmName, startDate, endDate, interval }) => {
          try {
            let targetSensorId = sensorId;

            if (!targetSensorId) {
                if (sensorName && farmName) {
                    const farm = await db.select().from(farms).where(or(eq(farms.name, farmName), like(farms.name, `%${farmName}%`))).limit(1);
                    if (farm.length > 0) {
                         const farmSensors = await db.select({ id: sensors.id })
                            .from(sensors)
                            .innerJoin(stations, eq(sensors.stationId, stations.id))
                            .where(and(eq(stations.farmId, farm[0].id), eq(stations.sensorType, 5)))
                            .limit(1);
                         if (farmSensors.length > 0) targetSensorId = farmSensors[0].id;
                    }
                } else if (sensorName) {
                    const sensor = await db.select().from(sensors).where(eq(sensors.name, sensorName)).limit(1);
                    if (sensor.length > 0) targetSensorId = sensor[0].id;
                } else if (farmName) {
                    const farm = await db.select().from(farms).where(like(farms.name, `%${farmName}%`)).limit(1);
                    if (farm.length > 0) {
                         const farmSensors = await db.select({ id: sensors.id })
                            .from(sensors)
                            .innerJoin(stations, eq(sensors.stationId, stations.id))
                            .where(and(eq(stations.farmId, farm[0].id), eq(stations.sensorType, 5)))
                            .limit(1);
                         if (farmSensors.length > 0) targetSensorId = farmSensors[0].id;
                    }
                }
            }

            if (!targetSensorId) return { error: 'Please provide a valid sensor ID, sensor Name, or Farm Name.' };

            const start = new Date(startDate);
            const end = new Date(endDate);
            end.setHours(23, 59, 59, 999);

            let dateFormat;
            if (interval === 'day') dateFormat = '%Y-%m-%d';
            else if (interval === 'week') dateFormat = '%Y-%u';
            else dateFormat = '%Y-%m';
            
            const timeGroup = sql`DATE_FORMAT(${manualSensors.observationTime}, ${dateFormat})`;

            const trend = await db.select({
              period: timeGroup,
              avgValue: sql<number>`AVG(${manualSensors.manualValue})`,
              count: sql<number>`COUNT(*)`
            })
            .from(manualSensors)
            .where(and(
              eq(manualSensors.sensorId, targetSensorId),
              between(manualSensors.observationTime, start, end)
            ))
            .groupBy(timeGroup)
            .orderBy(timeGroup);

            return trend;
          } catch (error) {
            console.error('Error in getManualTrend:', error);
            return { error: 'Error retrieving trend data' };
          }
        },
      }),
      getLocalMeters: tool({
        description: 'Get information about water meters (Physical and Virtual) from the Local ICC system. Use this to check flow readings, total volume, and history.',
        parameters: z.object({
            mode: z.enum(['list', 'virtual-list', 'details', 'virtual-details', 'history']).describe('The operation mode: "list" (all physical meters), "virtual-list" (all virtual meters), "details" (specific physical meter), "virtual-details" (specific virtual meter), "history" (recent history of a physical meter).'),
            id: z.number().optional().describe('The ID of the meter. Required for "details", "virtual-details", and "history" modes.'),
            name: z.string().optional().describe('The name of the meter. Can be used to filter lists or find ID.')
        }),
        execute: async ({ mode, id, name }) => {
          try {
            // 1. Check for active socket connection
            const activeSites = await db.select().from(tarsClients).where(and(eq(tarsClients.userId, currentUserId), eq(tarsClients.isActive, true)));
            
            if (activeSites.length === 0) {
                return { error: 'No active Local Tars Agent connected for this user. Please ensure the local agent is running.' };
            }

            const site = activeSites[0];
            const io = (global as any)._io;
            if (!io) return { error: 'Socket server not initialized.' };

            const roomSockets = await io.in(site.siteCode).fetchSockets();
            if (roomSockets.length === 0) return { error: 'Device not connected.' };
            
            const targetSocket = io.sockets.sockets.get(roomSockets[0].id);
            if (!targetSocket) return { error: 'Socket instance not found.' };

            // Helper to execute command
            const executeCommand = (cmd: string, params: any = {}) => {
                return new Promise((resolve) => {
                    let resolved = false;
                    const timer = setTimeout(() => {
                        if (!resolved) {
                            resolved = true;
                            resolve({ error: 'Timeout waiting for response' });
                        }
                    }, 15000);

                    targetSocket.emit('remote-command', {
                        command: cmd,
                        requestId: crypto.randomUUID(),
                        params
                    }, (arg1: any, arg2: any) => {
                        if (resolved) return;
                        resolved = true;
                        clearTimeout(timer);

                        let payload = null;
                        if (arg1 && (arg1.data || arg1.success)) payload = arg1;
                        else if (arg2 && (arg2.data || arg2.success)) payload = arg2;
                        else payload = arg1 || arg2;

                        if (!payload) {
                            resolve({ error: 'Empty response from remote device' });
                            return;
                        }
                        resolve(payload.data || payload);
                    });
                });
            };

            // 2. Determine command and params based on mode
            let command = '';
            switch (mode) {
                case 'list': command = 'meters:getAll'; break;
                case 'virtual-list': command = 'virtualMeters:getAll'; break;
                case 'details': command = 'meters:getById'; break;
                case 'virtual-details': command = 'virtualMeters:getById'; break;
                case 'history': command = 'meters:getHistory'; break;
                default: return { error: `Invalid mode: ${mode}` };
            }

            // 3. Resolve ID from Name if needed
            if ((mode === 'details' || mode === 'virtual-details' || mode === 'history') && !id && name) {
                const listCommand = mode.includes('virtual') ? 'virtualMeters:getAll' : 'meters:getAll';
                const listResult: any = await executeCommand(listCommand);
                
                if (listResult && Array.isArray(listResult)) {
                    const match = listResult.find((m: any) => m.Name?.toLowerCase().includes(name.toLowerCase()));
                    if (match) {
                        id = match.Id;
                    } else {
                        return { error: `Could not find meter with name "${name}"` };
                    }
                } else {
                    return { error: 'Failed to retrieve meter list for name resolution.' };
                }
            }

            if ((mode === 'details' || mode === 'virtual-details' || mode === 'history') && !id) {
                return { error: 'ID or Name is required for this mode.' };
            }

            // 4. Execute final command
            const params: any = {};
            if (id) params.id = id;

            const response: any = await executeCommand(command, params);

            // Filter by name if in list mode and name was provided
            if ((mode === 'list' || mode === 'virtual-list') && name && Array.isArray(response)) {
                const filtered = response.filter((m: any) => m.Name?.toLowerCase().includes(name.toLowerCase()));
                return filtered.length > 0 ? filtered : { message: `No meters found matching "${name}"` };
            }

            return response;

          } catch (error: any) {
            return { error: 'Error fetching local meters', details: error.message };
          }
        },
      }),
      getLocalPrograms: tool({
        description: 'Get information about Irrigation Programs from the Local ICC system. Use this to list programs, check their configuration, or see which valves/fertilizers are assigned to a program.',
        parameters: z.object({
            mode: z.enum(['list', 'details', 'valves', 'ferts']).describe('The operation mode: "list" (all programs), "details" (specific program info), "valves" (valves in a program), "ferts" (fertilizers in a program).'),
            id: z.number().optional().describe('The ID of the program. Required for "details", "valves", and "ferts" modes.'),
            name: z.string().optional().describe('The name of the program. Can be used to filter lists or find ID.')
        }),
        execute: async ({ mode, id, name }) => {
          try {
            // 1. Check for active socket connection
            const activeSites = await db.select().from(tarsClients).where(and(eq(tarsClients.userId, currentUserId), eq(tarsClients.isActive, true)));
            
            if (activeSites.length === 0) {
                return { error: 'No active Local Tars Agent connected for this user. Please ensure the local agent is running.' };
            }

            const site = activeSites[0];
            const io = (global as any)._io;
            if (!io) return { error: 'Socket server not initialized.' };

            const roomSockets = await io.in(site.siteCode).fetchSockets();
            if (roomSockets.length === 0) return { error: 'Device not connected.' };
            
            const targetSocket = io.sockets.sockets.get(roomSockets[0].id);
            if (!targetSocket) return { error: 'Socket instance not found.' };

            // Helper to execute command
            const executeCommand = (cmd: string, params: any = {}) => {
                return new Promise((resolve) => {
                    let resolved = false;
                    const timer = setTimeout(() => {
                        if (!resolved) {
                            resolved = true;
                            resolve({ error: 'Timeout waiting for response' });
                        }
                    }, 15000);

                    targetSocket.emit('remote-command', {
                        command: cmd,
                        requestId: crypto.randomUUID(),
                        params
                    }, (arg1: any, arg2: any) => {
                        if (resolved) return;
                        resolved = true;
                        clearTimeout(timer);

                        let payload = null;
                        if (arg1 && (arg1.data || arg1.success)) payload = arg1;
                        else if (arg2 && (arg2.data || arg2.success)) payload = arg2;
                        else payload = arg1 || arg2;

                        if (!payload) {
                            resolve({ error: 'Empty response from remote device' });
                            return;
                        }
                        resolve(payload.data || payload);
                    });
                });
            };

            // 2. Determine command and params based on mode
            let command = '';
            switch (mode) {
                case 'list': command = 'programs:getAll'; break;
                case 'details': command = 'programs:getById'; break;
                case 'valves': command = 'programs:getValves'; break;
                case 'ferts': command = 'programs:getFerts'; break;
                default: return { error: `Invalid mode: ${mode}` };
            }

            // 3. Resolve ID from Name if needed
            if ((mode === 'details' || mode === 'valves' || mode === 'ferts') && !id && name) {
                const listResult: any = await executeCommand('programs:getAll');
                
                if (listResult && Array.isArray(listResult)) {
                    const match = listResult.find((p: any) => p.Name?.toLowerCase().includes(name.toLowerCase()));
                    if (match) {
                        id = match.Id;
                    } else {
                        return { error: `Could not find program with name "${name}"` };
                    }
                } else {
                    return { error: 'Failed to retrieve program list for name resolution.' };
                }
            }

            if ((mode === 'details' || mode === 'valves' || mode === 'ferts') && !id) {
                return { error: 'ID or Name is required for this mode.' };
            }

            // 4. Execute final command
            const params: any = {};
            if (id) params.id = id;

            const response: any = await executeCommand(command, params);

            // Filter by name if in list mode and name was provided
            if (mode === 'list' && name && Array.isArray(response)) {
                const filtered = response.filter((p: any) => p.Name?.toLowerCase().includes(name.toLowerCase()));
                return filtered.length > 0 ? filtered : { message: `No programs found matching "${name}"` };
            }

            return response;

          } catch (error: any) {
            return { error: 'Error fetching local programs', details: error.message };
          }
        },
      }),
      getLocalAIs: tool({
        description: 'Get information about Analog Inputs (AIs) from the Local ICC system. Use this to check sensor readings, configuration, and data logger settings.',
        parameters: z.object({
            mode: z.enum(['list', 'details', 'datalogger']).describe('The operation mode: "list" (all AIs), "details" (specific AI info), "datalogger" (data logger config for an AI).'),
            id: z.number().optional().describe('The ID of the AI. Required for "details" and "datalogger" modes.'),
            name: z.string().optional().describe('The name of the AI. Can be used to filter lists or find ID.')
        }),
        execute: async ({ mode, id, name }) => {
          try {
            // 1. Check for active socket connection
            const activeSites = await db.select().from(tarsClients).where(and(eq(tarsClients.userId, currentUserId), eq(tarsClients.isActive, true)));
            
            if (activeSites.length === 0) {
                return { error: 'No active Local Tars Agent connected for this user. Please ensure the local agent is running.' };
            }

            const site = activeSites[0];
            const io = (global as any)._io;
            if (!io) return { error: 'Socket server not initialized.' };

            const roomSockets = await io.in(site.siteCode).fetchSockets();
            if (roomSockets.length === 0) return { error: 'Device not connected.' };
            
            const targetSocket = io.sockets.sockets.get(roomSockets[0].id);
            if (!targetSocket) return { error: 'Socket instance not found.' };

            // Helper to execute command
            const executeCommand = (cmd: string, params: any = {}) => {
                return new Promise((resolve) => {
                    let resolved = false;
                    const timer = setTimeout(() => {
                        if (!resolved) {
                            resolved = true;
                            resolve({ error: 'Timeout waiting for response' });
                        }
                    }, 15000);

                    targetSocket.emit('remote-command', {
                        command: cmd,
                        requestId: crypto.randomUUID(),
                        params
                    }, (arg1: any, arg2: any) => {
                        if (resolved) return;
                        resolved = true;
                        clearTimeout(timer);

                        let payload = null;
                        if (arg1 && (arg1.data || arg1.success)) payload = arg1;
                        else if (arg2 && (arg2.data || arg2.success)) payload = arg2;
                        else payload = arg1 || arg2;

                        if (!payload) {
                            resolve({ error: 'Empty response from remote device' });
                            return;
                        }
                        resolve(payload.data || payload);
                    });
                });
            };

            // 2. Determine command and params based on mode
            let command = '';
            switch (mode) {
                case 'list': command = 'ais:getAll'; break;
                case 'details': command = 'ais:getById'; break;
                case 'datalogger': command = 'ais:getDataLogger'; break;
                default: return { error: `Invalid mode: ${mode}` };
            }

            // 3. Resolve ID from Name if needed
            if ((mode === 'details' || mode === 'datalogger') && !id && name) {
                const listResult: any = await executeCommand('ais:getAll');
                
                if (listResult && Array.isArray(listResult)) {
                    const match = listResult.find((a: any) => a.Name?.toLowerCase().includes(name.toLowerCase()));
                    if (match) {
                        id = match.Id;
                    } else {
                        return { error: `Could not find AI with name "${name}"` };
                    }
                } else {
                    return { error: 'Failed to retrieve AI list for name resolution.' };
                }
            }

            if ((mode === 'details' || mode === 'datalogger') && !id) {
                return { error: 'ID or Name is required for this mode.' };
            }

            // 4. Execute final command
            const params: any = {};
            if (id) params.id = id;

            const response: any = await executeCommand(command, params);

            // Filter by name if in list mode and name was provided
            if (mode === 'list' && name && Array.isArray(response)) {
                const filtered = response.filter((a: any) => a.Name?.toLowerCase().includes(name.toLowerCase()));
                return filtered.length > 0 ? filtered : { message: `No AIs found matching "${name}"` };
            }

            return response;

          } catch (error: any) {
            return { error: 'Error fetching local AIs', details: error.message };
          }
        },
      }),
      getLocalAccumulations: tool({
        description: 'Get historical accumulation data for Valves or Meters (Physical/Virtual) from the Local ICC system. Use this to analyze water usage, fertilizer usage, or flow totals over a specific period.',
        parameters: z.object({
            target: z.enum(['valve', 'meter', 'virtual-meter']).describe('The type of entity to query: "valve", "meter" (physical), or "virtual-meter".'),
            id: z.number().optional().describe('The ID of the entity. Required if name is not provided.'),
            name: z.string().optional().describe('The name of the entity. Can be used to find the ID.'),
            startDate: z.string().describe('Start date in YYYY-MM-DD format.'),
            endDate: z.string().describe('End date in YYYY-MM-DD format.')
        }),
        execute: async ({ target, id, name, startDate, endDate }) => {
          try {
            // 1. Check for active socket connection
            const activeSites = await db.select().from(tarsClients).where(and(eq(tarsClients.userId, currentUserId), eq(tarsClients.isActive, true)));
            
            if (activeSites.length === 0) {
                return { error: 'No active Local Tars Agent connected for this user. Please ensure the local agent is running.' };
            }

            const site = activeSites[0];
            const io = (global as any)._io;
            if (!io) return { error: 'Socket server not initialized.' };

            const roomSockets = await io.in(site.siteCode).fetchSockets();
            if (roomSockets.length === 0) return { error: 'Device not connected.' };
            
            const targetSocket = io.sockets.sockets.get(roomSockets[0].id);
            if (!targetSocket) return { error: 'Socket instance not found.' };

            // Helper to execute command
            const executeCommand = (cmd: string, params: any = {}) => {
                return new Promise((resolve) => {
                    let resolved = false;
                    const timer = setTimeout(() => {
                        if (!resolved) {
                            resolved = true;
                            resolve({ error: 'Timeout waiting for response' });
                        }
                    }, 15000);

                    targetSocket.emit('remote-command', {
                        command: cmd,
                        requestId: crypto.randomUUID(),
                        params
                    }, (arg1: any, arg2: any) => {
                        if (resolved) return;
                        resolved = true;
                        clearTimeout(timer);

                        let payload = null;
                        if (arg1 && (arg1.data || arg1.success)) payload = arg1;
                        else if (arg2 && (arg2.data || arg2.success)) payload = arg2;
                        else payload = arg1 || arg2;

                        if (!payload) {
                            resolve({ error: 'Empty response from remote device' });
                            return;
                        }
                        resolve(payload.data || payload);
                    });
                });
            };

            // 2. Resolve ID from Name if needed
            if (!id && name) {
                let listCommand = '';
                if (target === 'valve') listCommand = 'valves:getAll';
                else if (target === 'meter') listCommand = 'meters:getAll';
                else if (target === 'virtual-meter') listCommand = 'virtualMeters:getAll';

                const listResult: any = await executeCommand(listCommand);
                
                if (listResult && Array.isArray(listResult)) {
                    const match = listResult.find((item: any) => item.Name?.toLowerCase().includes(name.toLowerCase()));
                    if (match) {
                        id = match.Id;
                    } else {
                        return { error: `Could not find ${target} with name "${name}"` };
                    }
                } else {
                    return { error: `Failed to retrieve ${target} list for name resolution.` };
                }
            }

            if (!id) {
                return { error: 'ID or Name is required.' };
            }

            // 3. Execute Accumulation Command
            let command = '';
            let params: any = { startDate, endDate };

            if (target === 'valve') {
                command = 'accumulations:valves';
                params.valveId = id;
            } else {
                command = 'accumulations:meters';
                params.entityId = id;
                params.entityType = target === 'virtual-meter' ? 3 : 2;
            }

            const response: any = await executeCommand(command, params);
            return response;

          } catch (error: any) {
            return { error: 'Error fetching local accumulations', details: error.message };
          }
        },
      }),
      /*
      verifyIccConnection: tool({
        description: 'Verify if the user\'s ICC PRO API credentials are valid and can successfully connect to the server.',
        parameters: z.object({}),
        execute: async () => {
          try {
            // 1. Get Credentials
            const credentials = await db.select().from(apiCredentials)
              .where(and(
                eq(apiCredentials.userId, currentUserId),
                eq(apiCredentials.provider, 'ICC'),
                eq(apiCredentials.status, 'active')
              ))
              .limit(1);

            if (credentials.length === 0) {
              console.log(`[ICC Debug] No credentials found for user ${currentUserId}`);
              return { error: 'No active ICC credentials found for this user.' };
            }

            console.log(`[ICC Debug] Found credentials for user ${currentUserId}. Testing connection...`);
            let creds = credentials[0].credentials;
            console.log('[ICC Debug] Raw credentials type:', typeof creds);
            console.log('[ICC Debug] Raw credentials value:', creds);

            if (typeof creds === 'string') {
                try {
                    creds = JSON.parse(creds);
                    console.log('[ICC Debug] Parsed credentials:', creds);
                } catch (e) {
                    console.error('[ICC Debug] Failed to parse credentials JSON:', e);
                    return { error: 'Invalid credentials format in database.' };
                }
            }

            const iccCreds = creds as IccCredentials;
            
            if (!iccCreds.url) {
                 console.error('[ICC Debug] Missing URL in credentials');
                 return { error: 'Invalid credentials: URL is missing.' };
            }

            // 2. Test Connection
            const client = new IccClient(iccCreds);
            const result = await client.checkConnection();
            console.log('[ICC Debug] Connection result:', result);

            return result;
          } catch (error: any) {
            console.error('[ICC Debug] Tool execution error:', error);
            return { error: 'Error verifying ICC connection: ' + error.message };
          }
        },
      }),
      getIccValves: tool({
        description: 'Get information about valves from the ICC PRO system. Can retrieve a simple list, detailed GIS data (location), or real-time status.',
        parameters: z.object({
            mode: z.enum(['list', 'gis', 'status']).optional().describe('The type of data to retrieve: "list" for basic info, "gis" for location/details, "status" for real-time status. Default is "list".'),
            valveName: z.string().optional().describe('Filter by valve name.')
        }),
        execute: async ({ mode, valveName }) => {
          try {
            const credentials = await db.select().from(apiCredentials)
              .where(and(eq(apiCredentials.userId, currentUserId), eq(apiCredentials.provider, 'ICC'), eq(apiCredentials.status, 'active')))
              .limit(1);

            if (credentials.length === 0) return { error: 'No active ICC credentials found.' };

            let creds = credentials[0].credentials;
            if (typeof creds === 'string') creds = JSON.parse(creds);
            
            const client = new IccClient(creds as IccCredentials);
            let results: any;

            if (mode === 'gis') {
                // GIS data usually contains location and configuration
                results = await client.getValvesGIS();
            } else if (mode === 'status') {
                // Status usually contains lists of open valves, alarms, etc.
                const statusData = await client.getValvesGISStatus();
                
                // Optimization: Fetch valve names to map IDs to Names, as status only gives IDs
                // This makes the response much more useful for the LLM
                let valveMap = new Map();
                try {
                    const valvesList = await client.getValves();
                    if (Array.isArray(valvesList)) {
                        valvesList.forEach((v: any) => valveMap.set(v.Id, v.Name));
                    }
                } catch (e) {
                    console.error('[ICC Debug] Failed to fetch valve names for mapping:', e);
                }

                // The API returns { status: [...] } or similar. Let's find the array.
                let statusList: any[] = [];
                if (statusData && Array.isArray(statusData.status)) {
                    statusList = statusData.status;
                } else if (Array.isArray(statusData)) {
                    statusList = statusData;
                }

                // Enrich with names
                statusList = statusList.map(s => ({
                    ...s,
                    Name: valveMap.get(s.Id) || `Valve ${s.Id}`
                }));

                if (valveName) {
                    const lower = valveName.toLowerCase();
                    results = statusList.filter(s => s.Name.toLowerCase().includes(lower));
                    if (results.length === 0) return { message: `No valves found matching "${valveName}"` };
                } else {
                    // Filter for active/interesting only to reduce token usage
                    // We keep valves that are Open (Manual/Program) or have Alarms/Failures
                    results = statusList.filter(s => 
                        s.manualopen || 
                        s.programopen || 
                        (s.IrrigationAlarm && s.IrrigationAlarm > 0) || 
                        s.commfail || 
                        s.hwfail
                    );

                    if (results.length === 0) {
                        return { 
                            message: "All valves are currently closed and operating normally (no alarms or failures).",
                            timestamp: statusData.LastUpdate 
                        };
                    }
                }
                
                return { 
                    activeValves: results, 
                    totalActive: results.length,
                    timestamp: statusData.LastUpdate 
                };

            } else {
                // Basic list
                results = await client.getValves();
            }

            // Filtering logic for non-status modes
            if (valveName && mode !== 'status') {
                const lower = valveName.toLowerCase();
                if (Array.isArray(results)) {
                    results = results.filter((v: any) => v.Name?.toLowerCase().includes(lower) || v.Description?.toLowerCase().includes(lower));
                }
            }
            
            return results;
          } catch (error: any) {
            return { error: 'Error retrieving ICC valves: ' + error.message };
          }
        },
      }),
      getIccPrograms: tool({
        description: 'Get the list of irrigation programs from the user\'s ICC PRO system. Use this to understand the irrigation logic and available programs. If the user asks for a specific program, provide the name or ID to filter the results.',
        parameters: z.object({
            detailed: z.boolean().optional().describe('If true, returns detailed program info including status. Default is false (general info).'),
            programName: z.string().optional().describe('The name of the program to filter by.'),
            programId: z.string().optional().describe('The ID of the program to filter by. Use this if the user specifies an ID.')
        }),
        execute: async ({ detailed, programName, programId }) => {
          try {
            console.log(`[ICC Debug] getIccPrograms called. Detailed: ${detailed}, Name: ${programName}, ID: ${programId}`);
            const credentials = await db.select().from(apiCredentials)
              .where(and(eq(apiCredentials.userId, currentUserId), eq(apiCredentials.provider, 'ICC'), eq(apiCredentials.status, 'active')))
              .limit(1);

            if (credentials.length === 0) return { error: 'No active ICC credentials found.' };

            let creds = credentials[0].credentials;
            if (typeof creds === 'string') creds = JSON.parse(creds);
            
            const client = new IccClient(creds as IccCredentials);
            
            // 1. Always fetch general list first to get IDs and GroupIDs
            console.log('[ICC Debug] Fetching general programs list...');
            const generalPrograms: any = await client.getProgramsGeneral();

            if (!Array.isArray(generalPrograms)) {
                console.error('[ICC Debug] API response is not an array:', generalPrograms);
                return { error: 'Received invalid data from ICC API' };
            }
            console.log(`[ICC Debug] General list has ${generalPrograms.length} items.`);

            let targetProgram = null;

            // 2. Find target by ID
            if (programId) {
                console.log(`[ICC Debug] Searching for ID: ${programId}`);
                // Use loose comparison or string conversion to be safe
                targetProgram = generalPrograms.find((p: any) => String(p.Id) === String(programId));
                if (!targetProgram) console.log(`[ICC Debug] ID ${programId} not found in general list.`);
            }

            // 3. Find target by Name if not found by ID
            if (!targetProgram && programName) {
                console.log(`[ICC Debug] Searching for Name: ${programName}`);
                const lowerName = programName.toLowerCase();
                const matches = generalPrograms.filter((p: any) => p.Name?.toLowerCase().includes(lowerName));
                
                if (matches.length > 0) {
                    targetProgram = matches[0];
                    console.log(`[ICC Debug] Found match by name: ${targetProgram.Name} (ID: ${targetProgram.Id})`);
                } else {
                    console.log(`[ICC Debug] No matches found for name: ${programName}`);
                }
            }

            // 4. If we found a specific target, get its details
            if (targetProgram) {
                const groupId = targetProgram.GroupId || targetProgram.groupId; // Handle casing
                const targetId = targetProgram.Id || targetProgram.id;

                console.log(`[ICC Debug] Found program "${targetProgram.Name}" (ID: ${targetId}) with GroupId: ${groupId}. Fetching details...`);

                if (groupId !== undefined) {
                    const detailedPrograms: any = await client.getProgramsDetailed({ utc: true, groupId: groupId });
                    console.log(`[ICC Debug] Detailed fetch returned ${Array.isArray(detailedPrograms) ? detailedPrograms.length : 'non-array'} items.`);
                    
                    if (Array.isArray(detailedPrograms)) {
                        // 1. Try to find exact match by ID (most reliable)
                        const exactMatch = detailedPrograms.find((p: any) => String(p.Id || p.id) === String(targetId));
                        if (exactMatch) {
                            console.log('[ICC Debug] Found exact detailed match by ID.');
                            return [exactMatch];
                        } else {
                            console.log('[ICC Debug] Exact ID match failed in detailed list. Dumping IDs in detailed list:', detailedPrograms.map((p:any) => p.Id));
                        }

                        // 2. Fallback: Filter detailed list by name again (if name was used)
                        if (programName) {
                            const lowerName = programName.toLowerCase();
                            const detailedMatches = detailedPrograms.filter((p: any) => p.Name?.toLowerCase().includes(lowerName));
                            if (detailedMatches.length > 0) {
                                console.log(`[ICC Debug] Found ${detailedMatches.length} detailed matches by name.`);
                                return detailedMatches;
                            }
                        }
                    } else {
                        console.log('[ICC Debug] Detailed programs response was not an array:', detailedPrograms);
                    }
                } else {
                    console.log('[ICC Debug] GroupId is undefined for this program.');
                }
                
                // Fallback if no GroupId or detailed fetch fails
                console.log('[ICC Debug] Detailed fetch failed or no match found. Returning general info.');
                return [targetProgram];
            }

            if (programName || programId) {
                 return { message: `No programs found matching "${programName || programId}"` };
            }

            // 5. If no filter, limit results to avoid context overflow
            if (detailed) {
                console.log('[ICC Debug] Fetching all detailed programs (no filter)...');
                const allDetailed = await client.getProgramsDetailed({ utc: true });
                if (Array.isArray(allDetailed) && allDetailed.length > 20) {
                     return { 
                        message: `Found ${allDetailed.length} programs. Showing first 20. Please search by name for specific ones.`,
                        programs: allDetailed.slice(0, 20) 
                    };
                }
                return allDetailed;
            }

            if (generalPrograms.length > 20) {
                console.log('[ICC Debug] Truncating result to 20 programs.');
                return { 
                    message: `Found ${generalPrograms.length} programs. Showing first 20. Please search by name for specific ones.`,
                    programs: generalPrograms.slice(0, 20) 
                };
            }

            return generalPrograms;
          } catch (error: any) {
            console.error('[ICC Debug] Error retrieving ICC programs:', error);
            return { error: 'Error retrieving ICC programs: ' + error.message };
          }
        },
      }),
      getIccSensors: tool({
        description: 'Get environmental sensors (temperature, humidity, rain, wind, etc.) from the ICC PRO system. Can retrieve a list, current values, or historical data.',
        parameters: z.object({
            mode: z.enum(['list', 'current', 'history']).describe('The operation mode: "list" for available sensors, "current" for real-time values, "history" for past data.'),
            name: z.string().optional().describe('Filter by sensor name.'),
            id: z.string().optional().describe('Filter by sensor ID. Required for history if name is not provided.'),
            startDate: z.string().optional().describe('Start date for history (YYYY-MM-DD). You MUST calculate this from relative terms like "today", "yesterday", "last week" based on the current date provided in system prompt.'),
            endDate: z.string().optional().describe('End date for history (YYYY-MM-DD). You MUST calculate this from relative terms based on the current date provided in system prompt.'),
            resolution: z.number().optional().describe('Data resolution for history: 0=All, 1=Hour, 2=Day, 3=Week, 4=Month, 5=Quarter, 6=Year. Default is 1 (Hour).')
        }),
        execute: async ({ mode, name, id, startDate, endDate, resolution }) => {
          try {
            console.log(`[ICC Debug] getIccSensors called. Mode: ${mode}, Name: ${name}, ID: ${id}`);
            const credentials = await db.select().from(apiCredentials)
              .where(and(eq(apiCredentials.userId, currentUserId), eq(apiCredentials.provider, 'ICC'), eq(apiCredentials.status, 'active')))
              .limit(1);

            if (credentials.length === 0) return { error: 'No active ICC credentials found.' };

            let creds = credentials[0].credentials;
            if (typeof creds === 'string') creds = JSON.parse(creds);
            
            const client = new IccClient(creds as IccCredentials);

            // Helper to find ID from Name
            const resolveId = async (searchName: string): Promise<number | null> => {
                console.log(`[ICC Debug] Resolving ID for sensor name: ${searchName}`);
                const list: any = await client.getSensors();
                if (!Array.isArray(list)) return null;
                const match = list.find((i: any) => i.Name?.toLowerCase().includes(searchName.toLowerCase()));
                if (match) console.log(`[ICC Debug] Found match: ${match.Name} (ID: ${match.Id})`);
                return match ? (match.Id || match.id) : null;
            };

            if (mode === 'history') {
                if (!startDate || !endDate) {
                    return { error: 'Start Date and End Date are required for history mode.' };
                }
                
                let targetId = id ? parseInt(id) : undefined;
                if (!targetId && name) {
                    targetId = await resolveId(name) || undefined;
                    if (!targetId) return { error: `Could not find Sensor named "${name}"` };
                }
                // Note: ID is optional for sensors history (returns all if omitted), but usually we want specific one if name provided.
                
                // Default resolution to 1 (Hour) if not provided
                const res = resolution !== undefined ? resolution : 1;

                // Format dates to YYYYMMDDHHmmss
                const formatToApiDate = (dateStr: string, isEnd: boolean) => {
                    // Remove non-digits
                    let clean = dateStr.replace(/\D/g, '');
                    
                    // If it's just YYYYMMDD (8 chars), append time
                    if (clean.length === 8) {
                        clean += isEnd ? '235959' : '000000';
                    }
                    // If it's YYYYMMDDHHmm (12 chars), append seconds
                    else if (clean.length === 12) {
                        clean += '00';
                    }
                    
                    // Ensure it's 14 chars
                    return clean.padEnd(14, '0').substring(0, 14);
                };

                const fromDate = formatToApiDate(startDate, false);
                const toDate = formatToApiDate(endDate, true);

                console.log(`[ICC Debug] Fetching sensor history. ID: ${targetId}, Res: ${res}, Range: ${fromDate} to ${toDate}`);
                
                const history = await client.getSensorsHistory({
                    from: fromDate,
                    to: toDate,
                    resolution: res,
                    id: targetId
                });
                
                return history;
            }

            if (mode === 'current') {
                let targetId = id ? parseInt(id) : undefined;
                if (!targetId && name) {
                    targetId = await resolveId(name) || undefined;
                }

                const params: any = { utc: true };
                if (targetId) params.ids = [targetId];

                const currentData = await client.getSensorsCurrent(params);
                
                if (Array.isArray(currentData) && currentData.length > 20 && !targetId) {
                     return { 
                        message: `Found ${currentData.length} sensors. Showing first 20. Please filter by name or ID.`,
                        data: currentData.slice(0, 20) 
                    };
                }
                return currentData;
            }

            // Default: List
            const list: any = await client.getSensors();
            if (!Array.isArray(list)) return { error: 'Invalid response from ICC API' };

            if (name) {
                const filtered = list.filter((i: any) => i.Name?.toLowerCase().includes(name.toLowerCase()));
                return filtered.length > 0 ? filtered : { message: `No sensors found matching "${name}"` };
            }
            
            if (id) {
                const match = list.find((i: any) => String(i.Id) === String(id));
                return match ? [match] : { message: `No sensor found with ID ${id}` };
            }

            if (list.length > 20) {
                return { 
                    message: `Found ${list.length} sensors. Showing first 20.`,
                    sensors: list.slice(0, 20) 
                };
            }
            return list;
          } catch (error: any) {
            return { error: 'Error retrieving ICC sensors: ' + error.message };
          }
        },
      }),
      manageIccSnapshots: tool({
        description: 'Manage GIS data snapshots for ICC valves. Use this to create a new snapshot (which returns a Client ID) or update an existing one.',
        parameters: z.object({
            action: z.enum(['create', 'update']).describe('The action to perform: "create" to make a new snapshot, "update" to acknowledge/update one.'),
            clientId: z.string().optional().describe('The Client ID required for the "update" action. This is returned when you create a snapshot.')
        }),
        execute: async ({ action, clientId }) => {
          try {
            const credentials = await db.select().from(apiCredentials)
              .where(and(eq(apiCredentials.userId, currentUserId), eq(apiCredentials.provider, 'ICC'), eq(apiCredentials.status, 'active')))
              .limit(1);

            if (credentials.length === 0) return { error: 'No active ICC credentials found.' };

            let creds = credentials[0].credentials;
            if (typeof creds === 'string') creds = JSON.parse(creds);
            
            const client = new IccClient(creds as IccCredentials);
            
            if (action === 'create') {
                return await client.createValvesSnapshot(true);
            } else if (action === 'update') {
                if (!clientId) return { error: 'Client ID is required for updating a snapshot.' };
                return await client.updateValvesSnapshot(clientId);
            }
          } catch (error: any) {
            return { error: `Error performing snapshot ${action}: ` + error.message };
          }
        },
      }),
      getIccMeters: tool({
        description: 'Get the list of water meters from the ICC PRO system. Use this to check flow readings and total volume.',
        parameters: z.object({}),
        execute: async () => {
          try {
            const credentials = await db.select().from(apiCredentials)
              .where(and(eq(apiCredentials.userId, currentUserId), eq(apiCredentials.provider, 'ICC'), eq(apiCredentials.status, 'active')))
              .limit(1);

            if (credentials.length === 0) return { error: 'No active ICC credentials found.' };

            let creds = credentials[0].credentials;
            if (typeof creds === 'string') creds = JSON.parse(creds);
            
            const client = new IccClient(creds as IccCredentials);
            return await client.getMeters();
          } catch (error: any) {
            return { error: 'Error retrieving ICC meters: ' + error.message };
          }
        },
      }),
      getIccVirtualMeters: tool({
        description: 'Get the list of virtual meters from the ICC PRO system. Virtual meters aggregate data from multiple physical meters or sources.',
        parameters: z.object({}),
        execute: async () => {
          try {
            const credentials = await db.select().from(apiCredentials)
              .where(and(eq(apiCredentials.userId, currentUserId), eq(apiCredentials.provider, 'ICC'), eq(apiCredentials.status, 'active')))
              .limit(1);

            if (credentials.length === 0) return { error: 'No active ICC credentials found.' };

            let creds = credentials[0].credentials;
            if (typeof creds === 'string') creds = JSON.parse(creds);
            
            const client = new IccClient(creds as IccCredentials);
            return await client.getVirtualMeters();
          } catch (error: any) {
            return { error: 'Error retrieving ICC virtual meters: ' + error.message };
          }
        },
      }),
      getIccAnalogInputs: tool({
        description: 'Get analog inputs (temperature, humidity, pressure, voltage, etc.) from the ICC PRO system. Can retrieve a list of inputs, their current real-time values, or historical data.',
        parameters: z.object({
            mode: z.enum(['list', 'current', 'history']).describe('The operation mode: "list" for available inputs, "current" for real-time values, "history" for past data.'),
            name: z.string().optional().describe('Filter by analog input name.'),
            id: z.string().optional().describe('Filter by analog input ID. Required for history if name is not provided.'),
            startDate: z.string().optional().describe('Start date for history (YYYY-MM-DD). You MUST calculate this from relative terms like "today", "yesterday", "last week" based on the current date provided in system prompt.'),
            endDate: z.string().optional().describe('End date for history (YYYY-MM-DD). You MUST calculate this from relative terms based on the current date provided in system prompt.'),
            resolution: z.number().optional().describe('Data resolution for history: 0=All, 1=Hour, 2=Day, 3=Week, 4=Month, 5=Quarter, 6=Year. Default is 1 (Hour).')
        }),
        execute: async ({ mode, name, id, startDate, endDate, resolution }) => {
          try {
            console.log(`[ICC Debug] getIccAnalogInputs called. Mode: ${mode}, Name: ${name}, ID: ${id}, Dates: ${startDate}-${endDate}`);
            const credentials = await db.select().from(apiCredentials)
              .where(and(eq(apiCredentials.userId, currentUserId), eq(apiCredentials.provider, 'ICC'), eq(apiCredentials.status, 'active')))
              .limit(1);

            if (credentials.length === 0) return { error: 'No active ICC credentials found.' };

            let creds = credentials[0].credentials;
            if (typeof creds === 'string') creds = JSON.parse(creds);
            
            const client = new IccClient(creds as IccCredentials);
            
            // Helper to find ID from Name
            const resolveId = async (searchName: string): Promise<number | null> => {
                console.log(`[ICC Debug] Resolving ID for name: ${searchName}`);
                const list: any = await client.getAnalogInputs();
                if (!Array.isArray(list)) {
                    console.error('[ICC Debug] getAnalogInputs returned non-array:', list);
                    return null;
                }
                const match = list.find((i: any) => i.Name?.toLowerCase().includes(searchName.toLowerCase()));
                if (match) console.log(`[ICC Debug] Found match: ${match.Name} (ID: ${match.Id})`);
                else console.log(`[ICC Debug] No match found for ${searchName}`);
                return match ? (match.Id || match.id) : null;
            };

            if (mode === 'history') {
                if (!startDate || !endDate) {
                    return { error: 'Start Date and End Date are required for history mode.' };
                }
                
                let targetId = id ? parseInt(id) : null;
                if (!targetId && name) {
                    targetId = await resolveId(name);
                    if (!targetId) return { error: `Could not find Analog Input named "${name}"` };
                }
                if (!targetId) return { error: 'ID or Name is required for history mode.' };

                // Default resolution to 1 (Hour) if not provided
                const res = resolution !== undefined ? resolution : 1;

                // Format dates to YYYYMMDDHHmmss
                // Input is expected to be YYYY-MM-DD or ISO string
                const formatToApiDate = (dateStr: string, isEnd: boolean) => {
                    // Remove non-digits
                    let clean = dateStr.replace(/\D/g, '');
                    
                    // If it's just YYYYMMDD (8 chars), append time
                    if (clean.length === 8) {
                        clean += isEnd ? '235959' : '000000';
                    }
                    // If it's YYYYMMDDHHmm (12 chars), append seconds
                    else if (clean.length === 12) {
                        clean += '00';
                    }
                    
                    // Ensure it's 14 chars
                    return clean.padEnd(14, '0').substring(0, 14);
                };

                const fromDate = formatToApiDate(startDate, false);
                const toDate = formatToApiDate(endDate, true);

                console.log(`[ICC Debug] Fetching history for ID ${targetId}, Res: ${res}, Range: ${fromDate} to ${toDate}`);
                const history = await client.getAnalogInputsHistory({
                    from: fromDate,
                    to: toDate,
                    resolution: res,
                    id: targetId
                });
                console.log(`[ICC Debug] History fetch success. Records: ${Array.isArray(history) ? history.length : 'unknown'}`);
                return history;
            } 
            
            if (mode === 'current') {
                let targetId = id ? parseInt(id) : undefined;
                
                // If name provided but no ID, try to resolve it
                if (!targetId && name) {
                    targetId = await resolveId(name);
                    if (!targetId) return { error: `Could not find Analog Input named "${name}"` };
                }

                // If we have an ID (either passed or resolved), get specific current data
                if (targetId) {
                    return await client.getAnalogInputsCurrent({ id: targetId, utc: true });
                }

                // Otherwise get all current data (might be large)
                const allCurrent = await client.getAnalogInputsCurrent({ utc: true });
                if (Array.isArray(allCurrent) && allCurrent.length > 20) {
                     return { 
                        message: `Found ${allCurrent.length} inputs. Showing first 20. Please filter by name or ID.`,
                        data: allCurrent.slice(0, 20) 
                    };
                }
                return allCurrent;
            }

            // Default: List
            const list: any = await client.getAnalogInputs();
            if (!Array.isArray(list)) return { error: 'Invalid response from ICC API' };

            if (name) {
                const filtered = list.filter((i: any) => i.Name?.toLowerCase().includes(name.toLowerCase()));
                return filtered.length > 0 ? filtered : { message: `No inputs found matching "${name}"` };
            }
            
            if (id) {
                const match = list.find((i: any) => String(i.Id) === String(id));
                return match ? [match] : { message: `No input found with ID ${id}` };
            }

            if (list.length > 20) {
                return { 
                    message: `Found ${list.length} analog inputs. Showing first 20.`,
                    inputs: list.slice(0, 20) 
                };
            }

            return list;

          } catch (error: any) {
            return { error: 'Error retrieving Analog Inputs: ' + error.message };
          }
        },
      }),
      getIccValvesAccumulation: tool({
        description: 'Get historical accumulation data for valves (water volume, time, fertilizer volume/time).',
        parameters: z.object({
            startDate: z.string().describe('Start date (YYYY-MM-DD).'),
            endDate: z.string().describe('End date (YYYY-MM-DD).'),
            resolution: z.number().optional().describe('Resolution: 0=All, 1=Hourly, 2=Daily, 3=Weekly, 4=Monthly, 5=Quarterly, 6=Yearly. Default is 2 (Daily).'),
            valveIds: z.array(z.number()).optional().describe('List of Valve IDs. If omitted, returns all valves.')
        }),
        execute: async ({ startDate, endDate, resolution, valveIds }) => {
          try {
            const credentials = await db.select().from(apiCredentials)
              .where(and(eq(apiCredentials.userId, currentUserId), eq(apiCredentials.provider, 'ICC'), eq(apiCredentials.status, 'active')))
              .limit(1);

            if (credentials.length === 0) return { error: 'No active ICC credentials found.' };

            let creds = credentials[0].credentials;
            if (typeof creds === 'string') creds = JSON.parse(creds);
            
            const client = new IccClient(creds as IccCredentials);

            const formatToApiDate = (dateStr: string, isEnd: boolean) => {
                let clean = dateStr.replace(/\D/g, '');
                if (clean.length === 8) clean += isEnd ? '235959' : '000000';
                else if (clean.length === 12) clean += '00';
                return clean.padEnd(14, '0').substring(0, 14);
            };

            const fromDate = formatToApiDate(startDate, false);
            const toDate = formatToApiDate(endDate, true);
            const res = resolution !== undefined ? resolution : 2;

            return await client.getValvesAccumulation({
                from: fromDate,
                to: toDate,
                resolution: res,
                ids: valveIds
            });
          } catch (error: any) {
            console.error('[ICC Debug] Error in getIccValvesAccumulation:', error);
            return { error: 'Error retrieving valve accumulation: ' + error.message };
          }
        }
      }),
      getIccMetersAccumulation: tool({
        description: 'Get historical accumulation data for meters (physical and virtual).',
        parameters: z.object({
            startDate: z.string().describe('Start date (YYYY-MM-DD).'),
            endDate: z.string().describe('End date (YYYY-MM-DD).'),
            resolution: z.number().optional().describe('Resolution: 0=All, 1=Hourly, 2=Daily, 3=Weekly, 4=Monthly, 5=Quarterly, 6=Yearly. Default is 2 (Daily).'),
            meterIds: z.array(z.number()).optional().describe('List of Physical Meter IDs.'),
            virtualMeterIds: z.array(z.number()).optional().describe('List of Virtual Meter IDs.')
        }),
        execute: async ({ startDate, endDate, resolution, meterIds, virtualMeterIds }) => {
          try {
            const credentials = await db.select().from(apiCredentials)
              .where(and(eq(apiCredentials.userId, currentUserId), eq(apiCredentials.provider, 'ICC'), eq(apiCredentials.status, 'active')))
              .limit(1);

            if (credentials.length === 0) return { error: 'No active ICC credentials found.' };

            let creds = credentials[0].credentials;
            if (typeof creds === 'string') creds = JSON.parse(creds);
            
            const client = new IccClient(creds as IccCredentials);

            const formatToApiDate = (dateStr: string, isEnd: boolean) => {
                let clean = dateStr.replace(/\D/g, '');
                if (clean.length === 8) clean += isEnd ? '235959' : '000000';
                else if (clean.length === 12) clean += '00';
                return clean.padEnd(14, '0').substring(0, 14);
            };

            const fromDate = formatToApiDate(startDate, false);
            const toDate = formatToApiDate(endDate, true);
            const res = resolution !== undefined ? resolution : 2;

            return await client.getMetersAccumulation({
                from: fromDate,
                to: toDate,
                resolution: res,
                mids: meterIds,
                vids: virtualMeterIds
            });
          } catch (error: any) {
            console.error('[ICC Debug] Error in getIccMetersAccumulation:', error);
            return { error: 'Error retrieving meters accumulation: ' + error.message };
          }
        }
      }),
      */
    },
  });

  return result.toDataStreamResponse();
});