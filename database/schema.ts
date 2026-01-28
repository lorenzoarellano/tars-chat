import { mysqlTable, int, varchar, mysqlEnum, datetime, decimal, json, float, text, boolean, unique } from 'drizzle-orm/mysql-core';
import { sql } from 'drizzle-orm';

export const users = mysqlTable('user', {
  id: int('id').autoincrement().primaryKey(),
  uid: varchar('uid', { length: 255 }).notNull(),
  parentUid: varchar('parent_uid', { length: 255 }).notNull(),
  level: mysqlEnum('level', ['god', 'admin', 'manager', 'technical']).notNull(),
  createdAt: datetime('createdAt').default(sql`CURRENT_TIMESTAMP`).notNull(),
});

export const farms = mysqlTable('farms', {
  id: int('id').autoincrement().primaryKey(),
  ownerId: int('owner_id').notNull(),
  name: varchar('name', { length: 50 }).notNull(),
  storagePath: varchar('storage_path', { length: 255 }).notNull(),
  cdt: datetime('cdt').notNull(),
  tierId: int('triedId').notNull(),
  davis: int('davis').notNull(),
  campbell: int('campbell').notNull(),
  internet: int('internet').notNull(),
  manual: int('manual').notNull(),
  history: int('history').notNull(),
  scoutStation: int('scoutStation').notNull(),
  scouts: int('scouts').notNull(),
  sampleTime: int('sampleTime').notNull(),
  davisNodes: int('davis_nodes').notNull().default(0),
});

export const sensors = mysqlTable('sensor', {
  id: int('id').autoincrement().primaryKey(),
  stationId: int('station_id'),
  name: varchar('name', { length: 50 }),
  type: int('sensor_type'),
  status: int('last_status').default(0),
  config: json('config'),
});

export const userCompany = mysqlTable('user_company', {
  id: int('id').autoincrement().primaryKey(),
  userId: int('user_id').notNull(),
  company: varchar('company', { length: 255 }).notNull().default(''),
  createdAt: datetime('createdAt').default(sql`CURRENT_TIMESTAMP`).notNull(),
});

export const packages = mysqlTable('packages', {
  id: int('id').autoincrement().primaryKey(),
  name: varchar('name', { length: 255 }).notNull(),
  costMonthly: decimal('cost_monthly', { precision: 10, scale: 2 }).notNull(),
  costYearly: decimal('cost_yearly', { precision: 10, scale: 2 }).notNull(),
  status: int('status').notNull().default(0),
});

export const features = mysqlTable('features', {
  id: int('id').autoincrement().primaryKey(),
  name: varchar('name', { length: 255 }).notNull(),
  units: varchar('units', { length: 50 }).notNull(),
  totalUnits: int('total_units').notNull().default(0),
  dbName: varchar('dbName', { length: 30 }),
});

export const packageFeatures = mysqlTable('package_features', {
  id: int('id').autoincrement().primaryKey(),
  packageId: int('package_id').notNull(),
  featureId: int('feature_id').notNull(),
});

export const userTier = mysqlTable('user_tier', {
  id: int('id').autoincrement().primaryKey(),
  owner: int('owner').notNull(),
  tier: int('tier').notNull(),
  tierMode: varchar('tierMode', { length: 20 }).notNull(),
  startDate: datetime('startDate').notNull(),
  endDate: datetime('endDate').notNull(),
  createdAt: datetime('createdAt').notNull(),
  status: int('status').notNull(),
  paymentID: varchar('paymentID', { length: 50 }).notNull(),
  receiptUrl: varchar('receiptUrl', { length: 255 }), // Assuming text is long enough, but varchar is safer for URLs usually
});

export const addons = mysqlTable('addons', {
  id: int('id').autoincrement().primaryKey(),
  name: varchar('name', { length: 255 }).notNull(),
  costUsd: decimal('cost_usd', { precision: 10, scale: 2 }).notNull(),
  billingPeriod: varchar('billing_period', { length: 20 }).notNull(),
  status: int('status').notNull().default(0),
  units: varchar('units', { length: 50 }).notNull().default('0'),
  totalUnits: int('total_units').notNull().default(0),
  dbName: varchar('dbName', { length: 50 }).notNull().default('0'),
});

export const userAddons = mysqlTable('user_addons', {
  id: int('id').autoincrement().primaryKey(),
  owner: int('owner').notNull(),
  primaryTier: int('primaryTier'),
  addonId: int('addon').notNull(),
  startDate: datetime('startDate'), // Using datetime for date fields as Drizzle mysql-core 'date' is sometimes string
  endDate: datetime('endDate'),
  status: int('status'),
  hasFarm: int('hasFarm'),
  paymentID: varchar('paymentID', { length: 50 }),
  receiptUrl: varchar('receiptUrl', { length: 255 }), // Using varchar for text if length is reasonable, or text if supported
});

export const apiCredentials = mysqlTable('api_credentials', {
  id: int('id').autoincrement().primaryKey(),
  userId: int('user_id').notNull(),
  provider: varchar('provider', { length: 100 }).notNull(),
  name: varchar('name', { length: 100 }),
  credentials: json('credentials').notNull(),
  status: mysqlEnum('status', ['active', 'inactive']).default('active'),
  createdAt: datetime('createdAt').default(sql`CURRENT_TIMESTAMP`).notNull(),
  updatedAt: datetime('updatedAt').default(sql`CURRENT_TIMESTAMP`).notNull(),
});

export const contactInformation = mysqlTable('contact_information', {
  id: int('id').autoincrement().primaryKey(),
  userId: int('user_id').notNull(),
  contactName: varchar('contact_name', { length: 100 }).notNull(),
  phone: varchar('phone', { length: 20 }).notNull(),
  email: varchar('email', { length: 100 }),
  isActive: int('is_active').notNull().default(1),
});

export const farmContacts = mysqlTable('farm_contacts', {
  id: int('id').autoincrement().primaryKey(),
  farmId: int('farm_id').notNull(),
  contactId: int('contact_id').notNull(),
  roleType: mysqlEnum('role_type', ['manager', 'supervisor', 'safety_officer', 'owner', 'emergency']).notNull().default('manager'),
});

export const stations = mysqlTable('station', {
  id: int('id').autoincrement().primaryKey(),
  farmId: int('farm_id').notNull(),
  sensorType: int('sensor_type').notNull(),
  name: varchar('name', { length: 50 }),
  location: varchar('location', { length: 250 }).default('-'),
  latitude: decimal('latitude', { precision: 10, scale: 6 }).default('0'),
  longitude: decimal('longitude', { precision: 10, scale: 6 }).default('0'),
  config: json('config'),
});

export const sensorType = mysqlTable('sensor_type', {
  id: int('id').autoincrement().primaryKey(),
  name: varchar('sensor_type', { length: 30 }).notNull(),
});

export const davis = mysqlTable('davis', {
  id: int('id').autoincrement().primaryKey(),
  sensorId: int('sensor_id'),
  observationTime: datetime('observation_time'),
  bar: float('bar').default(0),
  humOut: int('hum_out').default(0),
  tempOut: float('temp_out').default(0),
  windDir: int('wind_dir').default(0),
  windSpeed: int('wind_speed').default(0),
  etDay: float('et_day').default(0),
  rainDayIn: float('rain_day_in').default(0),
  solarRad: int('solar_rad').default(0),
  uv: int('uv').default(0),
  temperatureProbe: int('temperature_probe').default(0),
  soilMoistureSm150: float('soil_moisture_sm150').default(0),
  normallyClosed: int('normally_closed').default(0),
  etPast: float('etPast').default(0),
  weeklyRain: float('weekly_rain').default(0),
  monthlyRain: float('monthly_rain').default(0),
  yearlyRain: float('yearly_rain').default(0),
  m150x: text('m150x'),
});

export const soilScouts = mysqlTable('soil_scouts', {
  id: int('id').autoincrement().primaryKey(),
  sensorId: int('sensor_id').notNull(),
  observationTime: datetime('observation_time').default(sql`CURRENT_TIMESTAMP`).notNull(),
  moisture: float('moisture').notNull(),
  temperature: float('temperature').notNull(),
  conductivity: float('conductivity').notNull(),
  salinity: float('salinity').notNull(),
  waterBalance: float('water_balance').notNull(),
  dielectricity: float('dielectricity').notNull(),
  oxygen: float('oxygen').notNull().default(0),
});

export const campbell = mysqlTable('campbell', {
  id: int('id').autoincrement().primaryKey(),
  observationTime: datetime('observation_time'),
  sensorId: int('sensorId'),
  stationId: int('stationId'),
  iccId: int('iccId'),
  pTemp: float('pTemp').default(0),
  battVolt: float('batt_volt').default(0),
  airTempV: float('airTemp_v').default(0),
  vwc: float('vwc').default(0),
  soilTemp: float('soilTemp').default(0),
  permittivity: float('permittivity').default(0),
  conductivity: float('conductivity').default(0),
});

export const internetWeather = mysqlTable('internetWeather', {
  id: int('id').autoincrement().primaryKey(),
  sensorId: int('sensor_id').notNull(),
  observationTime: datetime('observation_time').default(sql`CURRENT_TIMESTAMP`).notNull(),
  weatherCode: float('weatherCode').notNull(),
  lat: float('lat').notNull(),
  lon: float('lon').notNull(),
  temperature: float('temperature').notNull(),
  dewPoint: float('dewPoint').notNull(),
  humidity: float('humidity').notNull(),
  windSpeed: float('windSpeed').notNull(),
  windDirection: float('windDirection').notNull(),
  pressureSurfaceLevel: float('pressureSurfaceLevel').notNull(),
  cloudCover: float('cloudCover').notNull(),
  uvIndex: float('uvIndex').notNull(),
  precipitationIntensity: float('precipitationIntensity').notNull(),
  precipitationProbability: float('precipitationProbability').notNull(),
  precipitationType: float('precipitationType').notNull(),
  hasThunder: int('hasThunder').notNull().default(0),
  heatIndex: float('heatIndex').default(0),
});

export const manualSensors = mysqlTable('manual_sensors', {
  id: int('id').autoincrement().primaryKey(),
  sensorId: int('sensor_id').notNull(),
  observationTime: datetime('observation_time').default(sql`CURRENT_TIMESTAMP`).notNull(),
  manualValue: float('manual_value').notNull(),
});

export const tarsClients = mysqlTable('tars_clients', {
  id: int('id').autoincrement().primaryKey(),
  userId: int('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  uid: varchar('uid', { length: 255 }).notNull(),
  siteCode: varchar('siteCode', { length: 50 }).notNull(),
  siteName: varchar('siteName', { length: 255 }).notNull(),
  dbServer: varchar('dbServer', { length: 255 }).default('localhost'),
  dbName: varchar('dbName', { length: 100 }).default('AGT'),
  isActive: boolean('isActive').default(true),
  lastConnectedAt: datetime('lastConnectedAt'),
  createdAt: datetime('createdAt').default(sql`CURRENT_TIMESTAMP`).notNull(),
  updatedAt: datetime('updatedAt').default(sql`CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP`),
}, (t) => ({
  uniqueUserSite: unique('unique_user_site').on(t.uid, t.siteCode),
}));
