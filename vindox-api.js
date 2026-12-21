(function (global) {
  'use strict';

  const SUPABASE_URL = 'https://zfrkwmcsbqofmnmpkmgm.supabase.co';
  const SUPABASE_ANON_KEY = 'sb_publishable_7wkrP5KHVAHu4WQdVZ81Ug_qROR9lmD';
  const OCR_EDGE_FUNCTION_NAME = 'parse-delivery-note';
  const DRIVER_AUTH_EDGE_FUNCTION_NAME = 'manage-driver-auth';

  const sb = (global.supabase && typeof global.supabase.createClient === 'function')
    ? global.supabase.createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
        auth: {
          persistSession: true,
          autoRefreshToken: true,
          detectSessionInUrl: false
        }
      })
    : null;

  let cachedMembership = null;
  let cachedMembershipUserId = null;

  function buildDriverLoginEmail(driverId, companyId, explicitEmail) {
    const email = String(explicitEmail || '').trim().toLowerCase();
    if (email) return email;
    const cleanDriver = String(driverId || '').trim().toLowerCase();
    const cleanCompany = String(companyId || '').trim().toLowerCase().replace(/[^a-z0-9]/g, '');
    if (!cleanDriver || !cleanCompany) return '';
    return `${cleanDriver}.${cleanCompany.slice(0, 8)}@drivers.vindox.local`;
  }

  function resolveCompanyId(explicitId) {
    if (explicitId) return String(explicitId).trim();
    if (cachedMembership && cachedMembership.company_id) {
      return String(cachedMembership.company_id).trim();
    }
    try {
      const drvSessionRaw = localStorage.getItem('vindox_driver_session_v1');
      if (drvSessionRaw) {
        const drvSession = JSON.parse(drvSessionRaw);
        if (drvSession && drvSession.companyId) return String(drvSession.companyId).trim();
        if (drvSession && drvSession.company_id) return String(drvSession.company_id).trim();
        if (drvSession && drvSession.ownerId) return String(drvSession.ownerId).trim();
        if (drvSession && drvSession.owner_id) return String(drvSession.owner_id).trim();
      }
    } catch (_e) {}
    return '';
  }

  function resolveHomeOrEndAddress(obj) {
    if (!obj || typeof obj !== 'object') return '';
    return String(
      obj.homeAddress ||
      obj.home_address ||
      obj.endAddress ||
      obj.end_address ||
      ''
    ).trim();
  }

  function normalizeRules(rules) {
    const base = { photo: false, video: false, signature: false, gps: true };
    if (!rules) return base;
    if (Array.isArray(rules)) {
      return {
        photo: rules.includes('photo'),
        video: rules.includes('video'),
        signature: rules.includes('signature'),
        gps: true
      };
    }
    if (typeof rules === 'string') {
      try {
        return normalizeRules(JSON.parse(rules));
      } catch (_e) {
        return base;
      }
    }
    return {
      photo: Boolean(rules.photo),
      video: Boolean(rules.video),
      signature: Boolean(rules.signature),
      gps: rules.gps !== false
    };
  }

  function rulesToArray(rules) {
    const n = normalizeRules(rules);
    const arr = [];
    if (n.photo) arr.push('photo');
    if (n.video) arr.push('video');
    if (n.signature) arr.push('signature');
    return arr;
  }

  function createDispatchId() {
    return 'MSG-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 7);
  }

  function emptyDispatchState() {
    return {
      activeMessage: null,
      history: []
    };
  }

  function normalizeDispatchMessage(raw, fallbackAt) {
    if (!raw || typeof raw !== 'object') return null;
    const text = String(raw.text || raw.message || raw.body || '').trim();
    if (!text) return null;

    const id = String(raw.id || raw.msgId || raw.messageId || '').trim() || ('MSG-LEGACY-' + text.slice(0, 24));
    const sentAt = String(raw.sentAt || raw.sent_at || raw.at || fallbackAt || new Date().toISOString());
    const readAt = raw.readAt || raw.read_at || null;
    const replyText = raw.replyText !== undefined
      ? String(raw.replyText || '').trim()
      : (raw.reply_text !== undefined ? String(raw.reply_text || '').trim() : '');
    const replyAt = raw.replyAt || raw.reply_at || null;
    const urgent = Boolean(raw.urgent || raw.priority === 'urgent');
    const sender = raw.sender === 'driver' ? 'driver' : 'chef';

    return {
      id,
      sender,
      text,
      urgent,
      sentAt,
      readAt,
      replyText: replyText || '',
      replyAt
    };
  }

  function parseDispatchPayload(rawValue, fallbackAt) {
    const base = emptyDispatchState();
    if (!rawValue) return base;

    if (typeof rawValue === 'object') {
      if (rawValue.__vindoxDispatch === true || rawValue.activeMessage !== undefined || Array.isArray(rawValue.history)) {
        const history = Array.isArray(rawValue.history)
          ? rawValue.history.map(item => normalizeDispatchMessage(item, fallbackAt)).filter(Boolean)
          : [];
        const active = normalizeDispatchMessage(rawValue.activeMessage, fallbackAt) || (history.length ? history[history.length - 1] : null);
        if (active && !history.some(h => h.id === active.id)) {
          history.push(active);
        }
        return {
          activeMessage: active,
          history: history.slice(-40)
        };
      }
      const single = normalizeDispatchMessage(rawValue, fallbackAt);
      if (single) {
        return {
          activeMessage: single,
          history: [single]
        };
      }
      return base;
    }

    const str = String(rawValue).trim();
    if (!str) return base;

    if (str.startsWith('{')) {
      try {
        const parsed = JSON.parse(str);
        return parseDispatchPayload(parsed, fallbackAt);
      } catch (_e) {}
    }

    const legacyMsg = {
      id: 'MSG-TXT-' + btoa(unescape(encodeURIComponent(str))).slice(0, 20) + '-' + String(fallbackAt || ''),
      sender: 'chef',
      text: str,
      urgent: false,
      sentAt: fallbackAt || new Date().toISOString(),
      readAt: null,
      replyText: '',
      replyAt: null
    };

    return {
      activeMessage: legacyMsg,
      history: [legacyMsg]
    };
  }

  function serializeDispatchPayload(stateObj) {
    const clean = parseDispatchPayload(stateObj);
    const history = Array.isArray(clean.history) ? clean.history.slice(-40) : [];
    const active = clean.activeMessage ? normalizeDispatchMessage(clean.activeMessage) : null;
    if (active && !history.some(h => h.id === active.id)) {
      history.push(active);
    }
    return JSON.stringify({
      __vindoxDispatch: true,
      activeMessage: active,
      history
    });
  }

  function getDispatchStateFromLiveRow(liveRow) {
    if (!liveRow) return emptyDispatchState();
    const fallbackAt = liveRow.driver_message_at || liveRow.updated_at || new Date().toISOString();
    return parseDispatchPayload(liveRow.driver_message, fallbackAt);
  }

  async function getSession() {
    if (!sb) return null;
    try {
      const { data } = await sb.auth.getSession();
      return (data && data.session) ? data.session : null;
    } catch (_e) {
      return null;
    }
  }

  async function getCurrentSessionUser() {
    const session = await getSession();
    return (session && session.user) ? session.user : null;
  }

  async function getMembershipForCurrentUser(forceRefresh = false) {
    if (!sb) return null;
    const user = await getCurrentSessionUser();
    if (!user) {
      cachedMembership = null;
      cachedMembershipUserId = null;
      return null;
    }
    if (!forceRefresh && cachedMembership && cachedMembershipUserId === user.id) {
      return cachedMembership;
    }
    const { data, error } = await sb
      .from('company_members')
      .select('user_id, company_id, role, driver_id')
      .eq('user_id', user.id)
      .maybeSingle();
    if (error) {
      console.warn('[VindoxAPI] getMembershipForCurrentUser error:', error.message);
      return null;
    }
    cachedMembership = data || null;
    cachedMembershipUserId = user.id;
    return cachedMembership;
  }

  async function signOut() {
    cachedMembership = null;
    cachedMembershipUserId = null;
    try {
      localStorage.removeItem('vindox_driver_session_v1');
    } catch (_e) {}
    if (!sb) return;
    await sb.auth.signOut();
  }

  function rowOwnerFallback(row) {
    return (row && (row.owner_id || row.company_id)) || null;
  }

  async function invokeEdgeFunctionWithAuth(functionName, body) {
    if (!sb) throw new Error('Supabase Client nicht initialisiert.');
    const session = await getSession();
    if (!session || !session.access_token) {
      throw new Error('Keine aktive Auth-Session vorhanden.');
    }

    const { data, error } = await sb.functions.invoke(functionName, {
      body,
      headers: {
        Authorization: `Bearer ${session.access_token}`
      }
    });

    if (error) {
      let detail = error.message || 'Unbekannter Edge-Function-Fehler';
      try {
        if (error.context && typeof error.context.json === 'function') {
          const errBody = await error.context.json();
          if (errBody && errBody.error) detail = errBody.error;
        }
      } catch (_e) {}
      throw new Error(detail);
    }

    if (data && data.error) {
      throw new Error(data.error);
    }
    return data;
  }

  async function extractAddressWithEdgeFunction(imageBase64, extraMeta = {}) {
    const cleanImg = String(imageBase64 || '').trim();
    if (!cleanImg) {
      throw new Error('Kein Bild für die KI-Auslesung vorhanden.');
    }

    const data = await invokeEdgeFunctionWithAuth(OCR_EDGE_FUNCTION_NAME, {
      imageBase64: cleanImg,
      imageUrl: cleanImg,
      dataUrl: cleanImg,
      companyId: resolveCompanyId(extraMeta.companyId),
      driverId: extraMeta.driverId || '',
      source: extraMeta.source || 'vindox-pwa'
    });

    const stops = Array.isArray(data && data.stops) ? data.stops : [];
    const first = stops[0] || {};

    return {
      stops,
      title: String((data && data.title) || first.note || '').trim(),
      address: String((data && data.address) || [first.street, first.city].filter(Boolean).join(', ') || '').trim(),
      notes: String((data && data.notes) || first.note || '').trim(),
      confidence: typeof (data && data.confidence) === 'number' ? data.confidence : 0.85,
      rawText: String((data && data.rawText) || '').trim()
    };
  }

  async function manageDriverAuth(payload) {
    if (!payload || !payload.action) {
      throw new Error('Aktion für manage-driver-auth fehlt.');
    }
    return invokeEdgeFunctionWithAuth(DRIVER_AUTH_EDGE_FUNCTION_NAME, payload);
  }

  async function loginDriverAuth({ email, driverId, companyId, password }) {
    if (!sb) throw new Error('Supabase Client nicht initialisiert.');
    const cleanId = String(driverId || '').trim().toUpperCase();
    const cleanPass = String(password || '');
    const cleanCompany = String(companyId || '').trim();

    if (!cleanPass) {
      throw new Error('Bitte ein Passwort eingeben.');
    }

    const loginEmail = buildDriverLoginEmail(cleanId, cleanCompany, email);
    if (!loginEmail) {
      throw new Error('Bitte E-Mail oder Fahrer-ID plus Firmen-ID angeben.');
    }

    const { data, error } = await sb.auth.signInWithPassword({
      email: loginEmail,
      password: cleanPass
    });
    if (error) {
      throw new Error('Fahrer-Login fehlgeschlagen: ' + error.message);
    }

    const member = await getMembershipForCurrentUser(true);
    if (!member || member.role !== 'driver') {
      await signOut();
      throw new Error('Dieser Account ist nicht als Fahrer freigeschaltet.');
    }

    const { data: driverRow, error: drvErr } = await sb
      .from('drivers')
      .select('id, name, phone, vehicle, status, rules, company_id, owner_id, auth_user_id')
      .eq('auth_user_id', data.user.id)
      .maybeSingle();

    if (drvErr || !driverRow) {
      await signOut();
      throw new Error('Fahrerprofil nicht gefunden.');
    }

    if (String(driverRow.status || '').toLowerCase() === 'inactive') {
      await signOut();
      throw new Error('Dieser Fahrer-Account ist deaktiviert.');
    }

    const resolvedCid = driverRow.company_id || member.company_id || null;
    const normalizedDriver = {
      ...driverRow,
      id: String(driverRow.id).trim(),
      name: driverRow.name || ('Fahrer ' + driverRow.id),
      companyId: resolvedCid,
      ownerId: driverRow.owner_id || resolvedCid,
      rules: normalizeRules(driverRow.rules)
    };

    try {
      localStorage.setItem('vindox_driver_session_v1', JSON.stringify({
        driverId: normalizedDriver.id,
        id: normalizedDriver.id,
        name: normalizedDriver.name,
        companyId: normalizedDriver.companyId,
        company_id: normalizedDriver.companyId,
        ownerId: normalizedDriver.ownerId,
        owner_id: normalizedDriver.ownerId,
        authUserId: data.user.id
      }));
    } catch (_e) {}

    return normalizedDriver;
  }

  // Kompatibilitäts-Wrapper: nutzt jetzt ausschließlich Supabase Auth
  async function loginDriver(driverId, password, companyId, email) {
    return loginDriverAuth({ driverId, password, companyId, email });
  }

  async function fetchDrivers(companyId) {
    if (!sb) return [];
    const cid = resolveCompanyId(companyId);
    let query = sb
      .from('drivers')
      .select('id, name, phone, vehicle, status, rules, company_id, owner_id, auth_user_id, created_at, updated_at')
      .order('created_at', { ascending: true });
    if (cid) query = query.eq('company_id', cid);

    const { data, error } = await query;
    if (error) {
      console.error('[VindoxAPI] fetchDrivers error:', error);
      return [];
    }

    return (data || []).map(row => ({
      id: row.id,
      name: row.name,
      phone: row.phone || '',
      vehicle: row.vehicle || '',
      status: row.status || 'active',
      authUserId: row.auth_user_id || null,
      companyId: row.company_id || row.owner_id || null,
      ownerId: row.owner_id || row.company_id || null,
      rules: normalizeRules(row.rules)
    }));
  }

  async function fetchDriverById(driverId, companyId) {
    if (!sb || !driverId) return null;
    const cid = resolveCompanyId(companyId);
    let query = sb
      .from('drivers')
      .select('id, name, phone, vehicle, status, rules, company_id, owner_id, auth_user_id, created_at, updated_at')
      .ilike('id', String(driverId).trim());
    if (cid) query = query.eq('company_id', cid);

    const { data, error } = await query.limit(1).maybeSingle();
    if (error || !data) return null;

    return {
      ...data,
      id: data.id,
      name: data.name,
      phone: data.phone || '',
      vehicle: data.vehicle || '',
      status: data.status || 'active',
      authUserId: data.auth_user_id || null,
      companyId: data.company_id || rowOwnerFallback(data),
      ownerId: data.owner_id || rowOwnerFallback(data),
      rules: normalizeRules(data.rules)
    };
  }

  async function upsertDriver(driver) {
    if (!driver || !driver.id) throw new Error('Fahrer-ID fehlt.');
    const action = driver.isNew ? 'create' : 'update';
    const res = await manageDriverAuth({
      action,
      driverId: String(driver.id).trim().toUpperCase(),
      name: String(driver.name || '').trim(),
      email: driver.email ? String(driver.email).trim().toLowerCase() : '',
      password: driver.password ? String(driver.password) : '',
      phone: String(driver.phone || '').trim(),
      vehicle: String(driver.vehicle || '').trim(),
      status: driver.status || 'active',
      rules: normalizeRules(driver.rules)
    });
    return (res && res.driver) || res;
  }

  async function deleteDriver(driverId) {
    if (!driverId) return false;
    await manageDriverAuth({
      action: 'delete',
      driverId: String(driverId).trim().toUpperCase()
    });
    return true;
  }

  async function fetchTours(companyId) {
    if (!sb) return [];
    const cid = resolveCompanyId(companyId);
    let query = sb.from('tours').select('*').order('updated_at', { ascending: false });
    if (cid) query = query.eq('company_id', cid);

    const { data, error } = await query;
    if (error) {
      console.error('[VindoxAPI] fetchTours error:', error);
      return [];
    }

    return (data || []).map(row => {
      const addr = resolveHomeOrEndAddress(row);
      return {
        id: row.id,
        driverId: row.driver_id,
        driverName: row.driver_name || '',
        title: row.title,
        notes: row.notes || '',
        homeAddress: addr,
        endAddress: addr,
        status: row.status || 'active',
        stops: Array.isArray(row.stops) ? row.stops : [],
        updatedAt: row.updated_at,
        companyId: row.company_id || rowOwnerFallback(row),
        ownerId: row.owner_id || rowOwnerFallback(row)
      };
    });
  }

  async function upsertTour(tour) {
    if (!sb || !tour) return null;
    const member = await getMembershipForCurrentUser();
    const cid = resolveCompanyId(tour.companyId || tour.company_id || (member && member.company_id));
    const oid = String(tour.ownerId || tour.owner_id || cid || '').trim() || null;
    const resolvedAddress = resolveHomeOrEndAddress(tour);

    const payload = {
      id: tour.id || ('T-' + Date.now()),
      driver_id: String(tour.driverId || tour.driver_id || '').trim().toUpperCase(),
      driver_name: String(tour.driverName || tour.driver_name || '').trim(),
      title: String(tour.title || 'Tour').trim(),
      notes: String(tour.notes || '').trim(),
      home_address: resolvedAddress,
      status: tour.status || 'active',
      stops: Array.isArray(tour.stops) ? tour.stops : [],
      updated_at: new Date().toISOString()
    };

    if (cid) payload.company_id = cid;
    if (oid) payload.owner_id = oid;

    const { data, error } = await sb
      .from('tours')
      .upsert(payload, { onConflict: 'id' })
      .select()
      .maybeSingle();

    if (error) {
      console.error('[VindoxAPI] upsertTour error:', error);
      throw new Error('Tour konnte nicht gespeichert werden: ' + error.message);
    }
    return data || payload;
  }

  async function deleteTour(tourId) {
    if (!sb || !tourId) return false;
    const { error } = await sb.from('tours').delete().eq('id', String(tourId).trim());
    if (error) {
      console.error('[VindoxAPI] deleteTour error:', error);
      return false;
    }
    return true;
  }

  async function fetchDriverLive(companyId) {
    if (!sb) return [];
    const cid = resolveCompanyId(companyId);
    let query = sb.from('driver_live').select('*');
    if (cid) query = query.eq('company_id', cid);

    const { data, error } = await query;
    if (error) {
      console.error('[VindoxAPI] fetchDriverLive error:', error);
      return [];
    }
    return data || [];
  }

  async function fetchDriverLiveById(driverId, companyId) {
    if (!sb || !driverId) return null;
    const cid = resolveCompanyId(companyId);
    let query = sb.from('driver_live').select('*').ilike('driver_id', String(driverId).trim());
    if (cid) query = query.eq('company_id', cid);

    const { data, error } = await query.limit(1).maybeSingle();
    if (error) return null;
    return data || null;
  }

  async function upsertDriverLive(live) {
    if (!sb || !live || !live.driverId) return null;
    const member = await getMembershipForCurrentUser();
    const cid = resolveCompanyId(live.companyId || live.company_id || (member && member.company_id));
    const oid = String(live.ownerId || live.owner_id || cid || '').trim() || null;
    const cleanDriverId = String(live.driverId).trim().toUpperCase();

    const payload = {
      driver_id: cleanDriverId,
      updated_at: new Date().toISOString()
    };

    if (cid) payload.company_id = cid;
    if (oid) payload.owner_id = oid;
    if (live.lat !== undefined) payload.lat = live.lat;
    if (live.lng !== undefined) payload.lng = live.lng;
    if (live.gpsText !== undefined) payload.gps_text = live.gpsText;
    if (live.currentStopIndex !== undefined) payload.current_stop_index = live.currentStopIndex;
    if (live.totalStops !== undefined) payload.total_stops = live.totalStops;
    if (live.currentStopTitle !== undefined) payload.current_stop_title = live.currentStopTitle;
    if (live.currentStopAddress !== undefined) payload.current_stop_address = live.currentStopAddress;
    if (live.tourStatus !== undefined) payload.tour_status = live.tourStatus;

    if (live.dispatchState !== undefined) {
      const serialized = serializeDispatchPayload(live.dispatchState);
      payload.driver_message = serialized;
      payload.driver_message_at = (live.dispatchState && live.dispatchState.activeMessage && live.dispatchState.activeMessage.sentAt)
        ? live.dispatchState.activeMessage.sentAt
        : new Date().toISOString();
    } else if (live.driverMessage !== undefined) {
      if (typeof live.driverMessage === 'string' && live.driverMessage.trim().startsWith('{')) {
        payload.driver_message = live.driverMessage;
      } else {
        const existingRow = await fetchDriverLiveById(cleanDriverId, cid || undefined);
        const currentState = getDispatchStateFromLiveRow(existingRow);
        const msgText = String(live.driverMessage || '').trim();
        const nowIso = new Date().toISOString();
        if (msgText) {
          const newMsg = {
            id: live.messageId || createDispatchId(),
            sender: 'chef',
            text: msgText,
            urgent: Boolean(live.urgent),
            sentAt: nowIso,
            readAt: null,
            replyText: '',
            replyAt: null
          };
          const nextHistory = [...currentState.history, newMsg].slice(-40);
          payload.driver_message = serializeDispatchPayload({
            activeMessage: newMsg,
            history: nextHistory
          });
          payload.driver_message_at = nowIso;
        } else {
          payload.driver_message = serializeDispatchPayload({
            activeMessage: null,
            history: currentState.history
          });
          payload.driver_message_at = nowIso;
        }
      }
    }

    const { data, error } = await sb
      .from('driver_live')
      .upsert(payload, { onConflict: 'driver_id' })
      .select()
      .maybeSingle();

    if (error) {
      console.error('[VindoxAPI] upsertDriverLive error:', error);
      return null;
    }
    return data || payload;
  }

  async function sendChefDispatchMessage(driverId, text, options = {}) {
    const cleanText = String(text || '').trim();
    if (!cleanText) {
      throw new Error('Bitte eine Funknachricht eingeben.');
    }
    const existingRow = await fetchDriverLiveById(driverId, options.companyId);
    const currentState = getDispatchStateFromLiveRow(existingRow);
    const nowIso = new Date().toISOString();

    const newMsg = {
      id: createDispatchId(),
      sender: 'chef',
      text: cleanText,
      urgent: Boolean(options.urgent),
      sentAt: nowIso,
      readAt: null,
      replyText: '',
      replyAt: null
    };

    const nextHistory = [...currentState.history, newMsg].slice(-40);
    return upsertDriverLive({
      driverId,
      companyId: options.companyId,
      ownerId: options.ownerId,
      dispatchState: {
        activeMessage: newMsg,
        history: nextHistory
      }
    });
  }

  async function acknowledgeChefDispatchMessage(driverId, messageId, companyId) {
    const existingRow = await fetchDriverLiveById(driverId, companyId);
    const currentState = getDispatchStateFromLiveRow(existingRow);
    const targetId = messageId || (currentState.activeMessage && currentState.activeMessage.id);
    if (!targetId) return existingRow;

    const nowIso = new Date().toISOString();
    let changed = false;

    const nextHistory = currentState.history.map(item => {
      if (item.id === targetId && !item.readAt) {
        changed = true;
        return { ...item, readAt: nowIso };
      }
      return item;
    });

    let nextActive = currentState.activeMessage;
    if (nextActive && nextActive.id === targetId && !nextActive.readAt) {
      changed = true;
      nextActive = { ...nextActive, readAt: nowIso };
    }

    if (!changed) return existingRow;

    return upsertDriverLive({
      driverId,
      companyId,
      dispatchState: {
        activeMessage: nextActive,
        history: nextHistory
      }
    });
  }

  async function replyToChefDispatchMessage(driverId, replyText, messageId, companyId) {
    const cleanReply = String(replyText || '').trim();
    if (!cleanReply) {
      throw new Error('Bitte eine Antwort eingeben.');
    }
    const existingRow = await fetchDriverLiveById(driverId, companyId);
    const currentState = getDispatchStateFromLiveRow(existingRow);
    const targetId = messageId || (currentState.activeMessage && currentState.activeMessage.id);
    if (!targetId) return existingRow;

    const nowIso = new Date().toISOString();

    const nextHistory = currentState.history.map(item => {
      if (item.id === targetId) {
        return {
          ...item,
          readAt: item.readAt || nowIso,
          replyText: cleanReply,
          replyAt: nowIso
        };
      }
      return item;
    });

    let nextActive = currentState.activeMessage;
    if (nextActive && nextActive.id === targetId) {
      nextActive = {
        ...nextActive,
        readAt: nextActive.readAt || nowIso,
        replyText: cleanReply,
        replyAt: nowIso
      };
    }

    return upsertDriverLive({
      driverId,
      companyId,
      dispatchState: {
        activeMessage: nextActive,
        history: nextHistory
      }
    });
  }

  async function uploadAssetIfDataUrl(dataUrl, path) {
    if (!sb || !dataUrl || typeof dataUrl !== 'string') return dataUrl || null;
    if (!dataUrl.startsWith('data:')) return dataUrl;

    try {
      const parts = dataUrl.split(',');
      const mimeMatch = parts[0].match(/:(.*?);/);
      const mime = mimeMatch ? mimeMatch[1] : 'application/octet-stream';
      const binary = atob(parts[1]);
      const len = binary.length;
      const bytes = new Uint8Array(len);
      for (let i = 0; i < len; i++) bytes[i] = binary.charCodeAt(i);
      const blob = new Blob([bytes], { type: mime });

      const { error } = await sb.storage
        .from('vindox-proofs')
        .upload(path, blob, { contentType: mime, upsert: true });

      if (error) {
        console.warn('[VindoxAPI] Storage upload fallback to dataUrl:', error.message);
        return dataUrl;
      }

      const { data: pub } = sb.storage.from('vindox-proofs').getPublicUrl(path);
      return (pub && pub.publicUrl) ? pub.publicUrl : dataUrl;
    } catch (e) {
      console.warn('[VindoxAPI] uploadAssetIfDataUrl exception:', e);
      return dataUrl;
    }
  }

  async function createProof(proof) {
    if (!sb || !proof) return null;
    const member = await getMembershipForCurrentUser();
    const cid = resolveCompanyId(proof.companyId || proof.company_id || (member && member.company_id));
    const oid = String(proof.ownerId || proof.owner_id || cid || '').trim() || null;

    const proofId = proof.id || ('PR-' + Date.now());
    const uploadedMedia = [];
    const rawMedia = Array.isArray(proof.media) ? proof.media : [];

    for (let i = 0; i < rawMedia.length; i++) {
      const item = rawMedia[i];
      const ext = item.type === 'video' ? 'mp4' : 'jpg';
      const url = await uploadAssetIfDataUrl(item.url, `${proofId}/media_${i}.${ext}`);
      uploadedMedia.push({ ...item, url });
    }

    const sigUrl = proof.signature
      ? await uploadAssetIfDataUrl(proof.signature, `${proofId}/signature.png`)
      : null;

    const payload = {
      id: proofId,
      tour_id: proof.tourId || null,
      driver_id: String(proof.driverId || '').trim().toUpperCase(),
      driver_name: String(proof.driverName || '').trim(),
      stop_id: proof.stopId || null,
      stop_seq: proof.stopSeq || 1,
      title: proof.title || '',
      address: proof.address || '',
      gps: proof.gps || '',
      timestamp_label: proof.timestampLabel || '',
      audit_hash: proof.auditHash || '',
      media: uploadedMedia,
      signature: sigUrl,
      metadata: proof.metadata || {},
      created_at: new Date().toISOString()
    };

    if (cid) payload.company_id = cid;
    if (oid) payload.owner_id = oid;

    const { data, error } = await sb
      .from('proofs')
      .upsert(payload, { onConflict: 'id' })
      .select()
      .maybeSingle();

    if (error) {
      console.error('[VindoxAPI] createProof error:', error);
      return null;
    }
    return data || payload;
  }

  async function fetchProofs(companyId) {
    if (!sb) return [];
    const cid = resolveCompanyId(companyId);
    let query = sb.from('proofs').select('*').order('created_at', { ascending: false });
    if (cid) query = query.eq('company_id', cid);

    const { data, error } = await query;
    if (error) {
      console.error('[VindoxAPI] fetchProofs error:', error);
      return [];
    }
    return (data || []).map(row => ({
      id: row.id,
      tourId: row.tour_id,
      driverId: row.driver_id,
      driverName: row.driver_name || '',
      stopId: row.stop_id,
      stopSeq: row.stop_seq,
      title: row.title || '',
      address: row.address || '',
      gps: row.gps || '',
      timestampLabel: row.timestamp_label || '',
      auditHash: row.audit_hash || '',
      media: Array.isArray(row.media) ? row.media : [],
      signature: row.signature || null,
      metadata: row.metadata || {},
      createdAt: row.created_at,
      companyId: row.company_id || rowOwnerFallback(row),
      ownerId: row.owner_id || rowOwnerFallback(row)
    }));
  }

  async function fetchInvoices(companyId) {
    if (!sb) return [];
    const cid = resolveCompanyId(companyId);
    let query = sb.from('invoices').select('*').order('created_at', { ascending: false });
    if (cid) query = query.eq('company_id', cid);

    const { data, error } = await query;
    if (error) {
      console.error('[VindoxAPI] fetchInvoices error:', error);
      return [];
    }
    return (data || []).map(row => ({
      id: row.id,
      customer: row.customer || '',
      amount: Number(row.amount || 0),
      status: row.status || 'open',
      dueDate: row.due_date || '',
      createdAt: row.created_at,
      companyId: row.company_id || rowOwnerFallback(row),
      ownerId: row.owner_id || rowOwnerFallback(row)
    }));
  }

  async function upsertInvoice(inv) {
    if (!sb || !inv) return null;
    const member = await getMembershipForCurrentUser();
    const cid = resolveCompanyId(inv.companyId || inv.company_id || (member && member.company_id));
    const oid = String(inv.ownerId || inv.owner_id || cid || '').trim() || null;

    const payload = {
      id: inv.id || ('RE-' + Date.now()),
      customer: String(inv.customer || '').trim(),
      amount: Number(inv.amount || 0),
      status: inv.status || 'open',
      due_date: inv.dueDate || inv.due_date || '',
      created_at: inv.createdAt || new Date().toISOString()
    };

    if (cid) payload.company_id = cid;
    if (oid) payload.owner_id = oid;

    const { data, error } = await sb
      .from('invoices')
      .upsert(payload, { onConflict: 'id' })
      .select()
      .maybeSingle();

    if (error) {
      console.error('[VindoxAPI] upsertInvoice error:', error);
      return null;
    }
    return data || payload;
  }

  async function deleteInvoice(id) {
    if (!sb || !id) return false;
    const { error } = await sb.from('invoices').delete().eq('id', String(id));
    if (error) {
      console.error('[VindoxAPI] deleteInvoice error:', error);
      return false;
    }
    return true;
  }

  async function fetchCompanySettings(companyId) {
    if (!sb) return null;
    const member = await getMembershipForCurrentUser();
    const cid = resolveCompanyId(companyId || (member && member.company_id));
    if (!cid) return null;

    const { data, error } = await sb
      .from('company_settings')
      .select('*')
      .eq('id', cid)
      .maybeSingle();

    if (error) {
      console.error('[VindoxAPI] fetchCompanySettings error:', error);
      return null;
    }
    return data;
  }

  async function upsertCompanySettings(settings) {
    if (!sb || !settings) return null;
    const member = await getMembershipForCurrentUser();
    const cid = resolveCompanyId(settings.id || settings.companyId || settings.company_id || (member && member.company_id));
    if (!cid) return null;

    const payload = {
      id: cid,
      company_name: String(settings.companyName || settings.company_name || '').trim(),
      contact_email: String(settings.contactEmail || settings.contact_email || '').trim(),
      phone: String(settings.phone || '').trim(),
      address: String(settings.address || '').trim(),
      tax_id: String(settings.taxId || settings.tax_id || '').trim(),
      plan_tier: settings.planTier || settings.plan_tier || 'Starter',
      updated_at: new Date().toISOString()
    };

    const { data, error } = await sb
      .from('company_settings')
      .upsert(payload, { onConflict: 'id' })
      .select()
      .maybeSingle();

    if (error) {
      console.error('[VindoxAPI] upsertCompanySettings error:', error);
      return null;
    }
    return data || payload;
  }

  function subscribeAll(onChange) {
    if (!sb || typeof onChange !== 'function') return () => {};
    const channel = sb.channel('vindox-realtime-' + Date.now());
    const tables = ['drivers', 'tours', 'driver_live', 'proofs', 'invoices', 'company_settings'];

    tables.forEach(tbl => {
      channel.on(
        'postgres_changes',
        { event: '*', schema: 'public', table: tbl },
        payload => onChange(tbl, payload)
      );
    });

    channel.subscribe();

    return () => {
      try {
        sb.removeChannel(channel);
      } catch (_e) {}
    };
  }

  global.VindoxAPI = {
    client: sb,
    buildDriverLoginEmail,
    normalizeRules,
    rulesToArray,
    createDispatchId,
    emptyDispatchState,
    normalizeDispatchMessage,
    parseDispatchPayload,
    serializeDispatchPayload,
    getDispatchStateFromLiveRow,
    getSession,
    getCurrentSessionUser,
    getMembershipForCurrentUser,
    signOut,
    extractAddressWithEdgeFunction,
    manageDriverAuth,
    loginDriverAuth,
    loginDriver,
    fetchDrivers,
    fetchDriverById,
    upsertDriver,
    deleteDriver,
    fetchTours,
    upsertTour,
    deleteTour,
    fetchDriverLive,
    fetchDriverLiveById,
    upsertDriverLive,
    sendChefDispatchMessage,
    acknowledgeChefDispatchMessage,
    replyToChefDispatchMessage,
    uploadAssetIfDataUrl,
    createProof,
    fetchProofs,
    fetchInvoices,
    upsertInvoice,
    deleteInvoice,
    fetchCompanySettings,
    upsertCompanySettings,
    subscribeAll
  };
})(window);
