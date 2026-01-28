import { $fetch } from 'ofetch';

export interface IccCredentials {
  url: string;
  username: string;
  password?: string;
  client_id: string;
  client_secret: string;
}

export class IccClient {
  private baseUrl: string;
  private credentials: IccCredentials;
  private accessToken: string | null = null;
  private refreshToken: string | null = null;
  private tokenExpiry: number = 0;

  constructor(credentials: IccCredentials) {
    this.baseUrl = credentials.url.replace(/\/$/, "");
    this.credentials = credentials;
  }

  private async request(path: string, options: any = {}) {
      await this.ensureToken();
      return $fetch(path, {
          baseURL: this.baseUrl,
          ...options,
          headers: {
              ...options.headers,
              Authorization: `Bearer ${this.accessToken}`
          }
      });
  }

  async ensureToken(): Promise<void> {
    const now = Date.now();
    if (this.accessToken && now < this.tokenExpiry - 10000) return;

    const params = new URLSearchParams();
    params.append("grant_type", "password");
    params.append("username", this.credentials.username);
    if (this.credentials.password) params.append("password", this.credentials.password);
    params.append("client_id", this.credentials.client_id);
    params.append("client_secret", this.credentials.client_secret);

    try {
        console.log(`[ICC Debug] Requesting token from: ${this.baseUrl}/token`);
        console.log(`[ICC Debug] Params: username=${this.credentials.username}, client_id=${this.credentials.client_id}`);
        
        const data: any = await $fetch("/token", {
            baseURL: this.baseUrl,
            method: 'POST',
            body: params,
            headers: { "Content-Type": "application/x-www-form-urlencoded" }
        });

        console.log('[ICC Debug] Token received successfully');
        this.accessToken = data.access_token;
        this.refreshToken = data.refresh_token;
        this.tokenExpiry = now + (data.expires_in ?? 7200) * 1000;
    } catch (error: any) {
        console.error('[ICC Debug] Token request failed:', error);
        if (error.data) {
             console.error('[ICC Debug] Error data:', error.data);
        }
        throw new Error("Authentication failed: " + (error.data?.error_description || error.message));
    }
  }

  async checkConnection(): Promise<{ success: boolean; message: string }> {
      try {
          console.log('[ICC Debug] Checking connection...');
          await this.ensureToken();
          return { success: true, message: "Successfully authenticated with ICC PRO." };
      } catch (error: any) {
          console.error('[ICC Debug] Connection check failed:', error.message);
          return { success: false, message: error.message };
      }
  }

  // ---------------- Valves ----------------
  async getValves() { return this.request(`/api/valves`); }
  
  async getValvesGIS(page?: number, pageSize?: number, clientId?: string) {
    const qp = new URLSearchParams();
    if (page) qp.set("page", String(page));
    if (pageSize) qp.set("pagesize", String(pageSize));
    if (clientId) qp.set("clientid", clientId);
    const qs = qp.toString();
    return this.request(`/api/valves/getgisdata${qs ? `?${qs}` : ""}`);
  }

  async getValvesGISStatus(updateSince?: string) {
    const qs = updateSince ? `?updatesince=${encodeURIComponent(updateSince)}` : "";
    return this.request(`/api/valves/getgisstatus${qs}`);
  }

  // ---------------- Programs --------------
  async getProgramsGeneral() { return this.request(`/api/programs`); }
  
  async getProgramsDetailed(opts?: { utc?: boolean; groupId?: number }) {
    const qp = new URLSearchParams();
    if (opts?.utc) qp.set("utc", "1");
    if (opts?.groupId != null) qp.set("groupId", String(opts.groupId));
    const qs = qp.toString();
    return this.request(`/api/programs/getprograms${qs ? `?${qs}` : ""}`);
  }

  // ---------------- Sensors ---------------
  async getSensors() { return this.request(`/api/sensors`); }
  
  async getSensorsCurrent(params?: { utc?: boolean; ids?: number[] }) {
    const qp = new URLSearchParams();
    if (params?.utc) qp.set("utc", "true");
    (params?.ids || []).forEach(id => qp.append("id", String(id)));
    const qs = qp.toString();
    return this.request(`/api/sensors/current${qs ? `?${qs}` : ""}`);
  }

  async createValvesSnapshot(includeData: boolean = true) {
    const body = includeData ? { includedata: true } : {};
    return this.request(`/api/valves/creategisdatasnapshot`, { method: 'POST', body });
  }

  async updateValvesSnapshot(clientId: string) {
    return this.request(`/api/valves/updategisdatasnapshot`, { method: 'POST', body: { clientid: clientId } });
  }

  // ---------------- Meters ----------------
  async getMeters() { return this.request(`/api/meters`); }

  // ---------------- Virtual Meters ----------------
  async getVirtualMeters() { return this.request(`/api/virtualmeters`); }

  // ---------------- Analog Inputs ----------------
  async getAnalogInputs() { return this.request(`/api/analoginputs`); }

  async getAnalogInputsCurrent(params?: { utc?: boolean; id?: number }) {
    const qp = new URLSearchParams();
    if (params?.utc) qp.set("utc", "true");
    if (params?.id) qp.set("id", String(params.id));
    const qs = qp.toString();
    return this.request(`/api/analoginputs/current${qs ? `?${qs}` : ""}`);
  }

  async getAnalogInputsHistory(params: { from: string; to: string; resolution: number; customDuration?: number; id: number }) {
    const qp = new URLSearchParams();
    qp.set("utc", "true");
    qp.set("fromdatetime", params.from);
    qp.set("todatetime", params.to);
    qp.set("resolution", String(params.resolution));
    if (params.customDuration) qp.set("CustomResolutionDuration", String(params.customDuration));
    qp.set("id", String(params.id));
    
    const qs = qp.toString();
    const url = `/api/analoginputs/history?${qs}`;
    console.log(`[ICC Debug] Requesting History URL: ${url}`);
    return this.request(url);
  }

  async getSensorsHistory(params: { from: string; to: string; resolution: number; customDuration?: number; id?: number }) {
    const qp = new URLSearchParams();
    qp.set("utc", "true");
    qp.set("fromdatetime", params.from);
    qp.set("todatetime", params.to);
    qp.set("resolution", String(params.resolution));
    if (params.customDuration) qp.set("CustomResolutionDuration", String(params.customDuration));
    if (params.id) qp.set("id", String(params.id));
    
    const qs = qp.toString();
    const url = `/api/sensors/history?${qs}`;
    console.log(`[ICC Debug] Requesting Sensors History URL: ${url}`);
    return this.request(url);
  }

  // ---------------- Accumulation (Valves & Meters) ----------------
  async getValvesAccumulation(params: { from: string; to: string; resolution: number; customDuration?: number; ids?: number[] }) {
    const qp = new URLSearchParams();
    qp.set("utc", "true");
    qp.set("fromdatetime", params.from);
    qp.set("todatetime", params.to);
    qp.set("resolution", String(params.resolution));
    if (params.customDuration) qp.set("CustomResolutionDuration", String(params.customDuration));
    if (params.ids) params.ids.forEach(id => qp.append("id", String(id)));
    
    const qs = qp.toString();
    const url = `/api/accumulation/valves?${qs}`;
    console.log(`[ICC Debug] Requesting Valves Accumulation URL: ${url}`);
    return this.request(url);
  }

  async getMetersAccumulation(params: { from: string; to: string; resolution: number; customDuration?: number; mids?: number[]; vids?: number[] }) {
    const qp = new URLSearchParams();
    qp.set("utc", "true");
    qp.set("fromdatetime", params.from);
    qp.set("todatetime", params.to);
    qp.set("resolution", String(params.resolution));
    if (params.customDuration) qp.set("CustomResolutionDuration", String(params.customDuration));
    if (params.mids) params.mids.forEach(id => qp.append("mid", String(id)));
    if (params.vids) params.vids.forEach(id => qp.append("vid", String(id)));
    
    const qs = qp.toString();
    const url = `/api/accumulation/meters?${qs}`;
    console.log(`[ICC Debug] Requesting Meters Accumulation URL: ${url}`);
    return this.request(url);
  }
}
