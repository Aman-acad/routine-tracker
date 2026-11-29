/* Routine Tracker — browser-only Google OAuth + Sheets storage.
   The OAuth Client ID is public. Never add a client secret here. */
const GOOGLE_CLIENT_ID = "753643067184-nvcqc2stpo30lravo97tbtqi6ju5nl1t.apps.googleusercontent.com";
const SCOPES = "openid email profile https://www.googleapis.com/auth/drive.file https://www.googleapis.com/auth/spreadsheets";
const STORAGE_KEY = "routine-tracker-spreadsheet-id";
const SESSION_TOKEN_KEY = "routine-tracker-access-token";
const SESSION_EXPIRY_KEY = "routine-tracker-token-expiry";
let accessToken = null;
let currentUser = null;
let spreadsheetId = localStorage.getItem(STORAGE_KEY);
let routines = [];
let logs = [];
let tasks = [];
let tokenClient = null;
let activeTab = "today";
let selectedDateISO = null;

const $ = (id) => document.getElementById(id);
const todayISO = () => {
  const d = new Date();
  return [d.getFullYear(), String(d.getMonth()+1).padStart(2,"0"), String(d.getDate()).padStart(2,"0")].join("-");
};
const escapeHTML = (value) => String(value ?? "").replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
function toast(message) {
  const el = $("toast"); el.textContent = message; el.classList.add("show");
  clearTimeout(toast.timer); toast.timer = setTimeout(() => el.classList.remove("show"), 2600);
}
function setSync(message, error=false) {
  $("sync-status").textContent = message;
  $("sync-dot").style.background = error ? "var(--bad)" : "var(--good)";
}
function showError(id, message) { $(id).textContent = message || ""; }
function googleReady() {
  return new Promise((resolve, reject) => {
    let tries = 0;
    const check = () => {
      if (window.google?.accounts?.oauth2) return resolve();
      if (++tries > 60) return reject(new Error("Google sign-in could not load. Check your internet connection and refresh."));
      setTimeout(check, 150);
    };
    check();
  });
}
async function signIn() {
  showError("auth-error", "");
  $("sign-in-button").disabled = true;
  $("sign-in-button").textContent = "Connecting…";
  try {
    await googleReady();
    tokenClient = google.accounts.oauth2.initTokenClient({
      client_id: GOOGLE_CLIENT_ID,
      scope: SCOPES,
      callback: async (response) => {
        $("sign-in-button").disabled = false;
        $("sign-in-button").innerHTML = '<span class="google-g" aria-hidden="true">G</span> Continue with Google';
        if (response.error) {
          showError("auth-error", "Google sign-in was not completed. Please try again.");
          return;
        }
        accessToken = response.access_token;
        const expiresAt = Date.now() + (Number(response.expires_in || 3600) * 1000);
        sessionStorage.setItem(SESSION_TOKEN_KEY, accessToken);
        sessionStorage.setItem(SESSION_EXPIRY_KEY, String(expiresAt));
        try { await initializeUser(); }
        catch (err) {
          console.error(err); showError("auth-error", friendlyError(err));
        }
      },
      error_callback: (err) => {
        $("sign-in-button").disabled = false;
        $("sign-in-button").innerHTML = '<span class="google-g" aria-hidden="true">G</span> Continue with Google';
        showError("auth-error", err?.message || "Google sign-in was interrupted.");
      }
    });
    tokenClient.requestAccessToken({prompt:""});
  } catch (err) {
    $("sign-in-button").disabled = false;
    $("sign-in-button").innerHTML = '<span class="google-g" aria-hidden="true">G</span> Continue with Google';
    showError("auth-error", err.message);
  }
}
function friendlyError(err) {
  const msg = String(err?.message || err);
  if (/403|permission|access/i.test(msg)) return "Google denied access. Check that Sheets API and Drive API are enabled and your account is a test user.";
  if (/origin|unauthorized_client/i.test(msg)) return "This website is not authorized in your Google OAuth client. Check the JavaScript origin.";
  return msg;
}
async function api(url, options={}) {
  const response = await fetch(url, {
    ...options,
    headers: {...(options.headers||{}), Authorization: "Bearer " + accessToken,
      ...(options.body ? {"Content-Type":"application/json"} : {})}
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    if (response.status === 401) {
      clearSessionToken();
      accessToken = null;
      $("tracker-screen").hidden = true;
      $("bottom-nav").hidden = true;
      $("welcome-screen").hidden = false;
      showError("auth-error", "Your Google session expired. Please sign in again.");
    }
    throw new Error(data.error?.message || ("Google API error (" + response.status + ")"));
  }
  return data;
}
function clearSessionToken() {
  sessionStorage.removeItem(SESSION_TOKEN_KEY);
  sessionStorage.removeItem(SESSION_EXPIRY_KEY);
}
async function restoreSession() {
  const token = sessionStorage.getItem(SESSION_TOKEN_KEY);
  const expiry = Number(sessionStorage.getItem(SESSION_EXPIRY_KEY) || 0);
  if (!token || !expiry || Date.now() >= expiry - 60000) {
    clearSessionToken();
    return;
  }
  accessToken = token;
  $("sign-in-button").disabled = true;
  $("sign-in-button").textContent = "Restoring your session…";
  try {
    await initializeUser();
  } catch (err) {
    console.warn("Saved session could not be restored:", err);
    clearSessionToken();
    accessToken = null;
    $("sign-in-button").disabled = false;
    $("sign-in-button").innerHTML = '<span class="google-g" aria-hidden="true">G</span> Continue with Google';
    $("welcome-screen").hidden = false;
    $("tracker-screen").hidden = true;
    $("bottom-nav").hidden = true;
    showError("auth-error", "Please sign in again to reconnect your Google Sheet.");
  }
}
async function initializeUser() {
  setSync("Connecting to your Google Drive…");
  const user = await api("https://www.googleapis.com/oauth2/v3/userinfo");
  currentUser = user;
  $("avatar-initials").textContent = (user.name || user.email || "U").trim().charAt(0).toUpperCase();
  $("account-button").hidden = false;
  const storedId = localStorage.getItem(STORAGE_KEY);
  if (storedId) {
    try {
      await api("https://sheets.googleapis.com/v4/spreadsheets/" + encodeURIComponent(storedId));
      spreadsheetId = storedId;
    } catch (_) { spreadsheetId = null; localStorage.removeItem(STORAGE_KEY); }
  }
  if (!spreadsheetId) spreadsheetId = await findOrCreateSpreadsheet();
  localStorage.setItem(STORAGE_KEY, spreadsheetId);
  await ensureTasksSheet();
  await loadData();
  const overdueTasksSynced = await markOverdueTasksMissed();
  const overdueRoutinesSynced = await markOverdueRoutineLogsMissed();
  $("welcome-screen").hidden = true;
  $("tracker-screen").hidden = false;
  $("bottom-nav").hidden = false;
  renderToday();
  const allOverdueSynced = overdueTasksSynced && overdueRoutinesSynced;
  setSync(allOverdueSynced ? "Synced with your Google Sheet" : "Connected — some overdue items need sync", !allOverdueSynced);
}
async function findOrCreateSpreadsheet() {
  setSync("Looking for your tracker spreadsheet…");
  const q = encodeURIComponent("name='My Routine Tracker' and mimeType='application/vnd.google-apps.spreadsheet' and trashed=false");
  const found = await api("https://www.googleapis.com/drive/v3/files?q=" + q + "&fields=files(id,name)&pageSize=10");
  if (found.files?.length) return found.files[0].id;
  setSync("Creating your personal tracker…");
  const created = await api("https://sheets.googleapis.com/v4/spreadsheets", {
    method:"POST",
    body:JSON.stringify({
      properties:{title:"My Routine Tracker"},
      sheets:[
        {properties:{title:"Activities",gridProperties:{frozenRowCount:1}}},
        {properties:{title:"Daily Logs",gridProperties:{frozenRowCount:1}}},
        {properties:{title:"Categories",gridProperties:{frozenRowCount:1}}},
        {properties:{title:"Settings",gridProperties:{frozenRowCount:1}}},
        {properties:{title:"Tasks",gridProperties:{frozenRowCount:1}}}
      ]
    })
  });
  const id = created.spreadsheetId;
  const headers = [
    ["Activities!A1:L1",[["Activity ID","Name","Type","Category","Description","Start Date","End Date","Frequency","Selected Days","Reminder Time","Active Status","Created At"]]],
    ["Daily Logs!A1:F1",[["Log ID","Activity ID","Scheduled Date","Status","Completion Timestamp","Notes"]]],
    ["Categories!A1:C1",[["Category ID","Name","Created At"]]],
    ["Settings!A1:B1",[["Setting Name","Setting Value"]]],
    ["Tasks!A1:H1",[["Task ID","Name","Description","Scheduled Date","Scheduled Time","Category","Status","Created At"]]]
  ];
  await api("https://sheets.googleapis.com/v4/spreadsheets/" + id + "/values:batchUpdate", {
    method:"POST", body:JSON.stringify({valueInputOption:"RAW",data:headers.map(([range,values])=>({range,values}))})
  });
  return id;
}
async function ensureTasksSheet() {
  const metadata = await api("https://sheets.googleapis.com/v4/spreadsheets/" + spreadsheetId + "?fields=sheets.properties.title");
  const hasTasks = (metadata.sheets || []).some(sheet => sheet.properties?.title === "Tasks");
  if (!hasTasks) {
    await api("https://sheets.googleapis.com/v4/spreadsheets/" + spreadsheetId + ":batchUpdate", {
      method:"POST",
      body:JSON.stringify({requests:[{addSheet:{properties:{title:"Tasks",gridProperties:{frozenRowCount:1}}}}]})
    });
  }
  const header = await api("https://sheets.googleapis.com/v4/spreadsheets/" + spreadsheetId + "/values/Tasks!A1:H1");
  if (!header.values?.length) {
    await api("https://sheets.googleapis.com/v4/spreadsheets/" + spreadsheetId + "/values/Tasks!A1:H1?valueInputOption=RAW", {
      method:"PUT",
      body:JSON.stringify({values:[["Task ID","Name","Description","Scheduled Date","Scheduled Time","Category","Status","Created At"]]})
    });
  }
}
async function loadData() {
  const ranges = ["Activities!A2:L","Daily Logs!A2:F","Tasks!A2:H"];
  const data = await api("https://sheets.googleapis.com/v4/spreadsheets/" + spreadsheetId + "/values:batchGet?ranges=" + ranges.map(encodeURIComponent).join("&ranges="));
  const values = data.valueRanges || [];
  routines = (values[0]?.values || []).map(r => ({
    id:r[0], name:r[1], type:r[2]||"Routine", category:r[3]||"", description:r[4]||"",
    startDate:r[5]||"", endDate:r[6]||"", frequency:r[7]||"Daily", days:r[8]||"",
    time:r[9]||"", active:r[10] !== "FALSE"
  })).filter(r=>r.active);
  logs = (values[1]?.values || []).map(r=>({id:r[0],activityId:r[1],date:r[2],status:r[3],completedAt:r[4]||""}));
  tasks = (values[2]?.values || []).map(r=>({
    id:r[0],name:r[1]||"",description:r[2]||"",date:r[3]||"",time:r[4]||"",
    category:r[5]||"",status:r[6]||"Pending",createdAt:r[7]||""
  }));
}
function normalizeTaskDate(value) {
  const raw = String(value ?? "").trim();
  if (!raw) return "";
  let match = raw.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (match) return match[1]+"-"+match[2].padStart(2,"0")+"-"+match[3].padStart(2,"0");
  match = raw.match(/^(\d{1,2})[\/.-](\d{1,2})[\/.-](\d{4})$/);
  if (match) {
    // Google Sheets may return dates in the spreadsheet's local day/month format.
    let day=Number(match[1]), month=Number(match[2]);
    if (day<=12 && month>12) [day,month]=[month,day];
    return match[3]+"-"+String(month).padStart(2,"0")+"-"+String(day).padStart(2,"0");
  }
  return "";
}
async function markOverdueTasksMissed() {
  const today = todayISO();
  const overdueIds = new Set(tasks.filter(task =>
    task.id && String(task.status||"Pending").trim().toLowerCase()==="pending" &&
    normalizeTaskDate(task.date) && normalizeTaskDate(task.date)<today
  ).map(task=>task.id));
  if (!overdueIds.size) return true;
  try {
    const sheet = await api("https://sheets.googleapis.com/v4/spreadsheets/"+spreadsheetId+"/values/Tasks!A2:H");
    const rows = sheet.values || [];
    const updates = [];
    const updatedIds = new Set();
    rows.forEach((row,index) => {
      const id=String(row[0]||"");
      if (id && overdueIds.has(id) && String(row[6]||"Pending").trim().toLowerCase()==="pending") {
        updates.push({range:"Tasks!G"+(index+2),values:[["Missed"]]});
        updatedIds.add(id);
      }
    });
    if (updates.length) {
      await api("https://sheets.googleapis.com/v4/spreadsheets/"+spreadsheetId+"/values:batchUpdate",{
        method:"POST",body:JSON.stringify({valueInputOption:"RAW",data:updates})
      });
      tasks.forEach(task=>{if(updatedIds.has(task.id)) task.status="Missed";});
      toast(updates.length+" overdue task"+(updates.length===1?"":"s")+" marked Missed");
    }
    if (updatedIds.size !== overdueIds.size) {
      console.warn("Some overdue tasks were not matched to rows in Tasks sheet.",{overdueIds:[...overdueIds],updatedIds:[...updatedIds]});
    }
    return true;
  } catch(err) {
    console.error("Could not mark overdue tasks as missed:",err);
    toast("Could not update overdue tasks: "+(err.message||"please check your connection"));
    return false;
  }
}
async function markOverdueRoutineLogsMissed() {
  const today = todayISO();
  const sheet = await api("https://sheets.googleapis.com/v4/spreadsheets/"+spreadsheetId+"/values/Daily Logs!A:F");
  const rows = sheet.values || [];
  const rowByKey = new Map();
  rows.forEach((row,index) => {
    if (index===0) return;
    const key = String(row[1]||"")+"|"+normalizeTaskDate(row[2]);
    if (row[1] && normalizeTaskDate(row[2])) rowByKey.set(key,{row,index});
  });
  const existingByKey = new Map(logs.map(log=>[log.activityId+"|"+normalizeTaskDate(log.date),log]));
  const updates = [];
  const newRecords = [];
  const changedLogs = [];
  routines.forEach(routine => {
    const start = normalizeTaskDate(routine.startDate) || today;
    if (start >= today) return;
    const cursor = new Date(start+"T00:00:00");
    const end = new Date(today+"T00:00:00");
    while (cursor < end) {
      const date = dateISO(cursor);
      if (isScheduled(routine,cursor)) {
        const key = routine.id+"|"+date;
        const existing = existingByKey.get(key);
        if (existing) {
          if (String(existing.status||"").toLowerCase()==="pending") {
            const sheetRow = rowByKey.get(key);
            if (sheetRow) updates.push({range:"Daily Logs!D"+(sheetRow.index+1),values:[["Missed"]]});
            changedLogs.push(existing);
          }
        } else {
          const record = ["log_"+crypto.randomUUID(),routine.id,date,"Missed","",""];
          newRecords.push(record);
          const newLog = {id:record[0],activityId:routine.id,date,status:"Missed",completedAt:""};
          logs.push(newLog);
          existingByKey.set(key,newLog);
        }
      }
      cursor.setDate(cursor.getDate()+1);
    }
  });
  try {
    if (updates.length) {
      await api("https://sheets.googleapis.com/v4/spreadsheets/"+spreadsheetId+"/values:batchUpdate",{
        method:"POST",body:JSON.stringify({valueInputOption:"RAW",data:updates})
      });
      changedLogs.forEach(log=>{log.status="Missed";log.completedAt="";});
    }
    if (newRecords.length) {
      await api("https://sheets.googleapis.com/v4/spreadsheets/"+spreadsheetId+"/values/"+encodeURIComponent("Daily Logs!A:F")+":append?valueInputOption=RAW&insertDataOption=INSERT_ROWS",{
        method:"POST",body:JSON.stringify({values:newRecords})
      });
    }
    const count = updates.length+newRecords.length;
    if (count) toast(count+" overdue routine"+(count===1?"":"s")+" marked Missed");
    return true;
  } catch(err) {
    // Reload logs on the next app initialization if a write failed.
    newRecords.forEach(record=>{const index=logs.findIndex(log=>log.id===record[0]);if(index>=0)logs.splice(index,1);});
    console.error("Could not mark overdue routines as missed:",err);
    toast("Could not update overdue routines: "+(err.message||"please check your connection"));
    return false;
  }
}
function logFor(id, date=selectedDateISO) { return logs.find(l=>l.activityId===id && l.date===date); }
function renderToday() {
  const date = new Date(selectedDateISO + "T00:00:00");
  $("today-label").textContent = selectedDateISO===todayISO() ? "TODAY" : "DATE PREVIEW";
  $("view-date").value = selectedDateISO;
  $("view-today-button").hidden = selectedDateISO===todayISO();
  const firstName = currentUser?.given_name || (currentUser?.name||"").split(" ")[0] || "there";
  $("greeting").textContent = "Hello, " + firstName + ".";
  const today = routines.filter(r=>isScheduled(r,date));
  const completed = today.filter(r=>logFor(r.id,selectedDateISO)?.status==="Completed").length;
  const percent = today.length ? Math.round(completed/today.length*100) : 0;
  $("completion-percent").textContent = percent;
  $("completed-count").textContent = completed + "/" + today.length;
  $("progress-ring").style.background = "conic-gradient(var(--accent) " + (percent*3.6) + "deg,#363636 0deg)";
  $("progress-ring").setAttribute("aria-label",percent+" percent completed");
  $("progress-caption").textContent = today.length ? (percent===100 ? "You showed up for yourself today." : completed ? "Keep your momentum going." : "One small step is enough to begin.") : "A fresh start. Add your first routine.";
  $("routine-list").innerHTML = today.length ? today.map(r=>{
    const status = logFor(r.id,selectedDateISO)?.status || "Pending";
    const previewOnly = selectedDateISO!==todayISO();
    const actions = status==="Pending"
      ? '<div class="task-actions"><button type="button" class="task-action complete" data-routine-status="Completed" data-routine-id="'+escapeHTML(r.id)+'" '+(previewOnly?'disabled title="Historical dates cannot be changed"':'')+'>Complete</button><button type="button" class="task-action skip" data-routine-status="Skipped" data-routine-id="'+escapeHTML(r.id)+'" '+(previewOnly?'disabled title="Historical dates cannot be changed"':'')+'>Skip</button></div>'
      : '<div class="task-actions"><button type="button" class="task-action pending" data-routine-status="Pending" data-routine-id="'+escapeHTML(r.id)+'" '+(previewOnly?'disabled title="Historical dates cannot be changed"':'')+'>Mark pending</button></div>';
    return '<article class="routine-card"><div class="routine-info"><div class="routine-name">'+escapeHTML(r.name)+'</div><div class="routine-meta">'+escapeHTML([r.category,r.time].filter(Boolean).join(" · ") || "Daily routine")+'</div>'+actions+'</div><span class="status-pill task-status '+status.toLowerCase()+'">'+escapeHTML(status)+'</span></article>';
  }).join("") : '<div class="empty-state"><span class="empty-icon">✦</span><h3>Start with one small promise</h3><p>Add a routine and make today count.</p></div>';
  $("routine-list").querySelectorAll("[data-routine-status]").forEach(btn=>btn.addEventListener("click",()=>updateRoutineStatus(btn.dataset.routineId,btn.dataset.routineStatus)));
  renderTasks("today");
}
function renderTasks(mode="today") {
  const list = $("task-list");
  if (!list) return;
  const visible = tasks.filter(task => mode==="planner" ? task.status==="Pending" : task.date===selectedDateISO);
  const sorted = visible.slice().sort((x,y)=>(x.date+x.time).localeCompare(y.date+y.time));
  list.innerHTML = sorted.length ? sorted.map(task => {
    const status = task.status || "Pending";
    const meta = [task.date,task.time,task.category].filter(Boolean).join(" · ");
    const actions = status==="Pending"
      ? '<div class="task-actions"><button type="button" class="task-action complete" data-task-status="Completed" data-task-id="'+escapeHTML(task.id)+'">Complete</button><button type="button" class="task-action skip" data-task-status="Skipped" data-task-id="'+escapeHTML(task.id)+'">Skip</button></div>'
      : '<div class="task-actions"><button type="button" class="task-action pending" data-task-status="Pending" data-task-id="'+escapeHTML(task.id)+'">Mark pending</button></div>';
    return '<article class="task-card"><div class="task-info"><div class="task-name">'+escapeHTML(task.name)+'</div>'+
      (task.description?'<div class="task-description">'+escapeHTML(task.description)+'</div>':'')+
      '<div class="task-meta">'+escapeHTML(meta)+'</div>'+actions+'</div><span class="status-pill task-status '+status.toLowerCase()+'">'+escapeHTML(status)+'</span></article>';
  }).join("") : '<div class="empty-state"><h3>No '+(mode==="planner"?"pending tasks":"tasks for this date")+'</h3><p>'+(mode==="planner"?"Add a one-time task or reminder below.":"Your one-time plans will appear here.")+'</p></div>';
  list.querySelectorAll("[data-task-status]").forEach(button=>button.addEventListener("click",()=>updateTaskStatus(button.dataset.taskId,button.dataset.taskStatus,mode)));
}
async function updateTaskStatus(id,nextStatus,mode="today") {
  const task = tasks.find(item=>item.id===id);
  if (!task || !["Pending","Completed","Skipped"].includes(nextStatus) || task.status===nextStatus) return;
  const buttons = $("task-list").querySelectorAll('[data-task-id="'+CSS.escape(id)+'"]');
  buttons.forEach(button=>button.disabled=true);
  setSync("Updating task status…");
  try {
    const sheet = await api("https://sheets.googleapis.com/v4/spreadsheets/"+spreadsheetId+"/values/Tasks!A:H");
    const rows = sheet.values || [];
    const rowIndex = rows.findIndex((row,index)=>index>0 && row[0]===id);
    if (rowIndex<1) throw new Error("Could not find this task in your Google Sheet. Refresh and try again.");
    const sheetRow = rowIndex+1;
    await api("https://sheets.googleapis.com/v4/spreadsheets/"+spreadsheetId+"/values/"+encodeURIComponent("Tasks!G"+sheetRow)+"?valueInputOption=RAW",{
      method:"PUT",body:JSON.stringify({values:[[nextStatus]]})
    });
    task.status=nextStatus;
    renderTasks(mode);
    if (mode==="today") renderTasks("today");
    toast("Task marked "+nextStatus.toLowerCase());
    setSync("Synced with your Google Sheet");
  } catch(err) {
    buttons.forEach(button=>button.disabled=false);
    setSync("Could not update task — try again",true);
    toast(friendlyError(err));
  }
}
function dateISO(date) {
  return [date.getFullYear(),String(date.getMonth()+1).padStart(2,"0"),String(date.getDate()).padStart(2,"0")].join("-");
}
function isScheduled(r,date) {
  const target = dateISO(date);
  if (r.startDate && r.startDate>target) return false;
  if (r.endDate && r.endDate<target) return false;
  const day = date.getDay();
  const days = String(r.days||"").split(",").filter(Boolean).map(Number);
  if (r.frequency==="Weekdays") return day>=1 && day<=5;
  if (r.frequency==="Selected days") return days.includes(day);
  if (r.frequency==="Every 2 days" || r.frequency==="Every 3 days" || r.frequency==="Custom interval") {
    const interval = r.frequency==="Every 2 days" ? 2 : r.frequency==="Every 3 days" ? 3 : Math.max(2,Number(r.days)||2);
    const anchor = new Date((r.startDate||target)+"T00:00:00");
    const current = new Date(target+"T00:00:00");
    const diff = Math.round((current-anchor)/86400000);
    return diff>=0 && diff%interval===0;
  }
  return true;
}
async function updateRoutineStatus(id,nextStatus) {
  const routine = routines.find(item=>item.id===id);
  if (!routine || !["Pending","Completed","Skipped"].includes(nextStatus) || selectedDateISO!==todayISO()) return;
  const existing = logFor(id,selectedDateISO);
  const stamp = new Date().toISOString();
  setSync("Saving your routine status…");
  try {
    const all = await api("https://sheets.googleapis.com/v4/spreadsheets/"+spreadsheetId+"/values/Daily Logs!A:F");
    const rows = all.values || [];
    let rowIndex = existing ? rows.findIndex((row,index)=>index>0 && row[0]===existing.id) : -1;
    if (rowIndex>=1) {
      await api("https://sheets.googleapis.com/v4/spreadsheets/"+spreadsheetId+"/values/"+encodeURIComponent("Daily Logs!D"+(rowIndex+1)+":E"+(rowIndex+1))+"?valueInputOption=RAW",{
        method:"PUT",body:JSON.stringify({values:[[nextStatus,nextStatus==="Completed"?stamp:""]]})
      });
      existing.status=nextStatus;existing.completedAt=nextStatus==="Completed"?stamp:"";
    } else {
      const record=["log_"+crypto.randomUUID(),id,selectedDateISO,nextStatus,nextStatus==="Completed"?stamp:"",""];
      await api("https://sheets.googleapis.com/v4/spreadsheets/"+spreadsheetId+"/values/"+encodeURIComponent("Daily Logs!A:F")+":append?valueInputOption=RAW&insertDataOption=INSERT_ROWS",{
        method:"POST",body:JSON.stringify({values:[record]})
      });
      logs.push({id:record[0],activityId:id,date:selectedDateISO,status:nextStatus,completedAt:record[4]});
    }
    renderToday();
    toast("Routine marked "+nextStatus.toLowerCase());
    setSync("Synced with your Google Sheet");
  } catch(err) {
    setSync("Could not save — try again",true);
    toast(friendlyError(err));
  }
}
function updateFrequencyFields() {
  const frequency = $("routine-frequency").value;
  $("selected-days-field").hidden = frequency!=="Selected days";
  $("interval-field").hidden = frequency!=="Custom interval";
}
async function addTask(event) {
  event.preventDefault();
  showError("task-form-error","");
  const formElement = event.currentTarget;
  const form = new FormData(formElement);
  const name = String(form.get("name")||"").trim();
  const date = String(form.get("date")||"");
  if (!name || !date) return;
  const record = [
    "task_"+crypto.randomUUID(),name,String(form.get("description")||"").trim(),
    date,String(form.get("time")||""),String(form.get("category")||""),
    "Pending",new Date().toISOString()
  ];
  const button = $("add-task-button");
  button.disabled = true;
  button.textContent = "Saving…";
  setSync("Saving your task…");
  try {
    await api("https://sheets.googleapis.com/v4/spreadsheets/"+spreadsheetId+"/values/"+encodeURIComponent("Tasks!A:H")+":append?valueInputOption=RAW&insertDataOption=INSERT_ROWS",{
      method:"POST",body:JSON.stringify({values:[record]})
    });
    tasks.push({id:record[0],name:record[1],description:record[2],date:record[3],time:record[4],category:record[5],status:record[6],createdAt:record[7]});
    formElement.reset();
    $("task-date").value = todayISO();
    renderTasks(activeTab==="planner"?"planner":"today");
    toast("Task saved to your tracker");
    setSync("Synced with your Google Sheet");
  } catch(err) {
    showError("task-form-error",friendlyError(err));
    setSync("Could not save task — try again",true);
  } finally {
    button.disabled = false;
    button.textContent = "Add task";
  }
}
async function addRoutine(event) {
  event.preventDefault(); showError("form-error","");
  const formElement = event.currentTarget;
  const form = new FormData(formElement);
  const name = String(form.get("name")||"").trim();
  if (!name) return;
  const id = "activity_"+crypto.randomUUID();
  const frequency = String(form.get("frequency")||"Daily");
  const selectedDays = frequency==="Selected days" ? form.getAll("days").join(",") : frequency==="Custom interval" ? String(Math.max(2,Math.min(365,Number(form.get("interval")||2)))) : "";
  if (frequency==="Selected days" && !selectedDays) { showError("form-error","Choose at least one weekday."); return; }
  const row = [id,name,"Recurring",String(form.get("category")||""),"",todayISO(),"",frequency,selectedDays,String(form.get("time")||""),"TRUE",new Date().toISOString()];
  $("add-routine-button").disabled=true; $("add-routine-button").textContent="Saving…";
  try {
    await api("https://sheets.googleapis.com/v4/spreadsheets/"+spreadsheetId+"/values/"+encodeURIComponent("Activities!A:L")+":append?valueInputOption=RAW&insertDataOption=INSERT_ROWS",{
      method:"POST",body:JSON.stringify({values:[row]})
    });
    routines.push({id,name,type:"Recurring",category:row[3],time:row[9],active:true,frequency,days:selectedDays,startDate:row[5]});
    formElement.reset(); updateFrequencyFields(); renderToday(); toast("Routine added to your tracker");
    setSync("Synced with your Google Sheet");
  } catch(err) { showError("form-error",friendlyError(err)); }
  finally { $("add-routine-button").disabled=false; $("add-routine-button").textContent="Add routine"; }
}
function renderProgress() {
  const today = new Date();
  const days = [];
  const stats = {Completed:0,Missed:0,Skipped:0,Pending:0};
  for (let offset=6; offset>=0; offset--) {
    const date = new Date(today.getFullYear(),today.getMonth(),today.getDate()-offset);
    const iso = dateISO(date);
    const scheduled = routines.filter(r=>isScheduled(r,date));
    const dayStats = {date:iso,label:date.toLocaleDateString(undefined,{weekday:"short"}),scheduled:scheduled.length,Completed:0,Missed:0,Skipped:0,Pending:0};
    scheduled.forEach(routine=>{
      const log=logs.find(item=>item.activityId===routine.id && normalizeTaskDate(item.date)===iso);
      const status=log && ["Completed","Missed","Skipped"].includes(log.status) ? log.status : "Pending";
      dayStats[status]++;
      stats[status]++;
    });
    days.push(dayStats);
  }
  const total=Object.values(stats).reduce((sum,value)=>sum+value,0);
  const completed=stats.Completed;
  const consistency=total?Math.round(completed/total*100):0;
  const taskStats={Completed:0,Missed:0,Skipped:0,Pending:0};
  tasks.forEach(task=>{const status=taskStats[task.status]!==undefined?task.status:"Pending";taskStats[status]++;});
  const maxDay=Math.max(1,...days.map(day=>day.scheduled));
  const dailyRows=days.map(day=>{
    const pct=day.scheduled?Math.round(day.Completed/day.scheduled*100):0;
    return '<div class="progress-day"><div class="progress-day-top"><strong>'+day.label+'</strong><span>'+day.Completed+'/'+day.scheduled+' completed</span></div><div class="progress-track"><span style="width:'+pct+'%"></span></div><div class="progress-day-meta"><span>'+day.Missed+' missed</span><span>'+day.Skipped+' skipped</span><span>'+day.Pending+' pending</span></div></div>';
  }).join("");
  const routineRows=routines.map(r=>{
    const own=logs.filter(log=>log.activityId===r.id);
    const counts={Completed:0,Missed:0,Skipped:0};
    own.forEach(log=>{if(counts[log.status]!==undefined)counts[log.status]++;});
    const done=counts.Completed+counts.Missed+counts.Skipped;
    return '<div class="progress-routine"><div class="progress-routine-name">'+escapeHTML(r.name)+'</div><div class="progress-routine-counts"><span class="good-text">'+counts.Completed+' done</span><span class="bad-text">'+counts.Missed+' missed</span><span>'+counts.Skipped+' skipped</span></div><div class="progress-track"><span style="width:'+(done?Math.round(counts.Completed/done*100):0)+'%"></span></div></div>';
  }).join("");
  $("routine-list").innerHTML=
    '<section class="progress-overview"><p class="eyebrow">LAST 7 DAYS</p><div class="progress-overview-main"><div><div class="progress-number">'+consistency+'<small>%</small></div><p class="muted">Routine consistency</p></div><div class="progress-total"><strong>'+completed+'</strong><span>completed</span></div></div>'+
    '<div class="progress-stat-grid"><div><strong>'+stats.Missed+'</strong><span>Missed</span></div><div><strong>'+stats.Skipped+'</strong><span>Skipped</span></div><div><strong>'+stats.Pending+'</strong><span>Pending</span></div></div></section>'+
    '<section class="progress-section"><div class="section-heading"><div><p class="eyebrow">DAY BY DAY</p><h2>Your week</h2></div></div><div class="progress-days">'+(dailyRows||'<p class="muted">No activity yet.</p>')+'</div></section>'+
    '<section class="progress-section"><div class="section-heading"><div><p class="eyebrow">ROUTINE HISTORY</p><h2>By routine</h2></div></div><div class="progress-routines">'+(routineRows||'<div class="empty-state"><h3>No routines yet</h3><p>Add a routine to start tracking consistency.</p></div>')+'</div></section>'+
    '<section class="progress-section task-progress"><div class="section-heading"><div><p class="eyebrow">ONE-TIME PLANS</p><h2>Tasks & reminders</h2></div></div><div class="progress-stat-grid"><div><strong>'+taskStats.Completed+'</strong><span>Completed</span></div><div><strong>'+taskStats.Missed+'</strong><span>Missed</span></div><div><strong>'+taskStats.Skipped+'</strong><span>Skipped</span></div><div><strong>'+taskStats.Pending+'</strong><span>Pending</span></div></div></section>';
}
function switchTab(tab) {
  activeTab=tab;
  document.querySelectorAll(".nav-item").forEach(b=>b.classList.toggle("active",b.dataset.tab===tab));
  if(tab==="today") {
    $("add-panel").hidden=false; $("task-panel").hidden=true; $("task-section").hidden=false;
    renderToday();
  }
  else if(tab==="planner") {
    $("add-panel").hidden=true; $("task-section").hidden=false; $("task-panel").hidden=false;
    renderTasks("planner");
    $("task-panel").scrollIntoView({behavior:"smooth",block:"start"});
  }
  else if(tab==="progress") { $("add-panel").hidden=true; $("task-panel").hidden=true; $("task-section").hidden=true; renderProgress(); }
  else if(tab==="settings") { $("add-panel").hidden=true; $("task-panel").hidden=true; $("task-section").hidden=true; $("routine-list").innerHTML='<div class="add-panel"><p class="eyebrow">PREFERENCES</p><h2>Choose your theme</h2><div class="theme-grid">'+[["black","Midnight"],["light","Light"],["slate","Slate"],["rose","Rose"],["indigo","Indigo"],["ocean","Ocean"]].map(([v,n])=>'<button class="theme-choice" data-theme="'+v+'">'+n+'</button>').join("")+'</div><p class="muted" style="margin:18px 0 8px">Signed in as</p><p>'+escapeHTML(currentUser?.email||"")+'</p><p class="muted" style="margin:18px 0 8px">Spreadsheet</p><p>My Routine Tracker</p><button class="text-button" id="sign-out-button" type="button">Sign out</button></div><div class="add-panel danger-zone"><p class="eyebrow">DANGER ZONE</p><h2>Reset all data</h2><p class="muted danger-copy">Permanently clear all tracker entries from your Google spreadsheet, including routines, completion history, categories and saved settings. Your spreadsheet and Google sign-in will be kept.</p><button class="danger-button" id="reset-data-button" type="button">Reset all data</button><div class="reset-confirm" id="reset-confirm-panel" hidden><p class="danger-copy"><strong>Are you absolutely sure?</strong> This cannot be undone. Your existing tracker records will be cleared.</p><div class="confirm-actions"><button class="text-button" id="cancel-reset-button" type="button">Cancel</button><button class="danger-button" id="confirm-reset-button" type="button">Yes, clear all data</button></div></div></div>'; document.querySelectorAll(".theme-choice").forEach(b=>b.addEventListener("click",()=>{document.documentElement.dataset.theme=b.dataset.theme==="black"?"":b.dataset.theme;localStorage.setItem("routine-tracker-theme",b.dataset.theme);toast("Theme updated");})); $("sign-out-button").addEventListener("click",signOut); $("reset-data-button").addEventListener("click",()=>{$("reset-confirm-panel").hidden=false;$("reset-data-button").hidden=true;}); $("cancel-reset-button").addEventListener("click",()=>{$("reset-confirm-panel").hidden=true;$("reset-data-button").hidden=false;}); $("confirm-reset-button").addEventListener("click",resetAllData); }
}
async function resetAllData() {
  const button = $("confirm-reset-button");
  button.disabled = true;
  button.textContent = "Clearing…";
  setSync("Clearing your tracker data…");
  try {
    const ranges = ["Activities!A2:Z","Daily Logs!A2:Z","Categories!A2:Z","Settings!A2:Z","Tasks!A2:Z"];
    await api("https://sheets.googleapis.com/v4/spreadsheets/"+spreadsheetId+"/values:batchClear", {
      method:"POST",
      body:JSON.stringify({ranges})
    });
    routines = [];
    logs = [];
    tasks = [];
    localStorage.removeItem("routine-tracker-theme");
    delete document.documentElement.dataset.theme;
    selectedDateISO = todayISO();
    renderToday();
    setSync("Your tracker has been reset");
    toast("All tracker data cleared. Your spreadsheet is ready for a fresh start.");
    switchTab("settings");
  } catch(err) {
    setSync("Could not reset your data — try again",true);
    toast(friendlyError(err));
    button.disabled = false;
    button.textContent = "Yes, clear all data";
  }
}
function signOut() {
  if(accessToken && window.google?.accounts?.oauth2) google.accounts.oauth2.revoke(accessToken,()=>{});
  accessToken=null;currentUser=null;spreadsheetId=null;clearSessionToken();
  $("tracker-screen").hidden=true;$("bottom-nav").hidden=true;$("welcome-screen").hidden=false;$("account-button").hidden=true;
  $("sign-in-button").disabled=false;$("sign-in-button").innerHTML='<span class="google-g" aria-hidden="true">G</span> Continue with Google';
  toast("Signed out. Your spreadsheet remains in Google Drive.");
}
function init() {
  selectedDateISO = todayISO();
  const theme=localStorage.getItem("routine-tracker-theme");
  if(theme && theme!=="black") document.documentElement.dataset.theme=theme;
  $("sign-in-button").addEventListener("click",signIn);
  $("routine-form").addEventListener("submit",addRoutine);
  $("task-form").addEventListener("submit",addTask);
  $("task-date").value = todayISO();
  $("routine-frequency").addEventListener("change", updateFrequencyFields);
  $("view-date").value = selectedDateISO;
  $("view-date").addEventListener("change", () => {
    if (!$("view-date").value) return;
    selectedDateISO = $("view-date").value;
    renderToday();
  });
  $("view-today-button").addEventListener("click", () => {
    selectedDateISO = todayISO();
    renderToday();
  });
  updateFrequencyFields();
  $("add-routine-shortcut").addEventListener("click",()=>$("routine-name").focus());
  document.querySelectorAll(".nav-item").forEach(b=>b.addEventListener("click",()=>switchTab(b.dataset.tab)));
  $("account-button").addEventListener("click",()=>switchTab("settings"));
  restoreSession();
}
document.addEventListener("DOMContentLoaded",init);
