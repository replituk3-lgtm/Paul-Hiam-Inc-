import express from "express";
import helmet from "helmet";
import multer from "multer";
import { createClient } from "@supabase/supabase-js";
import { stringify } from "csv-stringify";

const app = express();
app.use(helmet());
app.use(express.urlencoded({ extended: true }));
app.use(express.json());

const PORT = process.env.PORT || 3000;

// ===== ENV VARIABLES (Railway) =====
const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const ADMIN_KEY = process.env.ADMIN_KEY;
const CLIENT_TOKEN = process.env.CLIENT_TOKEN;
const DEFAULT_JOB_ID = process.env.DEFAULT_JOB_ID || "job-1";

if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY || !ADMIN_KEY || !CLIENT_TOKEN) {
  throw new Error("Missing required environment variables");
}

// Supabase client (server-side only)
const supabase = createClient(
  SUPABASE_URL,
  SUPABASE_SERVICE_ROLE_KEY,
  { auth: { persistSession: false } }
);

// Multer in-memory upload (no local disk)
const upload = multer({ storage: multer.memoryStorage() });

// ===== HELPERS =====
const adminGuard = (req, res, next) => {
  if ((req.query.key || req.headers["x-admin-key"]) !== ADMIN_KEY) {
    return res.status(403).send("Forbidden");
  }
  next();
};

const clientGuard = (req, res, next) => {
  if ((req.query.token || req.headers["x-client-token"]) !== CLIENT_TOKEN) {
    return res.status(403).send("Forbidden");
  }
  next();
};

const escapeHtml = (s = "") =>
  String(s).replace(/[&<>"']/g, c =>
    ({ "&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;" }[c])
  );

const moneyToPence = (v) =>
  Math.round(Number(String(v || "").replace(/[^0-9.]/g, "")) * 100 || 0);

const penceToMoney = (p) => (Number(p || 0) / 100).toFixed(2);

const makeKey = (jobId, name) =>
  `${jobId}/${Date.now()}_${name.replace(/[^a-zA-Z0-9._-]/g, "_")}`;

async function signedUrl(bucket, key) {
  const { data, error } = await supabase
    .storage
    .from(bucket)
    .createSignedUrl(key, 600);
  if (error) throw error;
  return data.signedUrl;
}

async function listExpenses(jobId) {
  const { data, error } = await supabase
    .from("expenses")
    .select("*")
    .eq("job_id", jobId)
    .order("expense_date", { ascending: false });
  if (error) throw error;
  return data;
}

// ===== BASIC PAGE TEMPLATE =====
const page = (title, body) => `<!doctype html>
<html>
<head>
<meta charset="utf-8"/>
<title>${escapeHtml(title)}</title>
<style>
body{font-family:system-ui;margin:24px;max-width:1100px}
table{border-collapse:collapse;width:100%}
th,td{border:1px solid #ddd;padding:8px}
th{background:#f5f5f5}
img{max-height:80px;cursor:pointer;border:1px solid #ccc}
dialog img{max-width:95vw;max-height:85vh}
</style>
</head>
<body>
${body}
<dialog id="img"><img id="imgx"/></dialog>
<script>
function show(u){imgx.src=u;img.showModal()}
</script>
</body>
</html>`;

// ===== ROUTES =====
app.get("/", (_, res) =>
  res.send("Expense portal running")
);

// ===== ADMIN =====
app.get("/admin", adminGuard, async (req, res) => {
  const jobId = req.query.job_id || DEFAULT_JOB_ID;
  const rows = await listExpenses(jobId);

  const enriched = await Promise.all(rows.map(async r => ({
    ...r,
    receipt: await signedUrl("receipts", r.receipt_object_key),
    job: await signedUrl("job_photos", r.job_photo_object_key)
  })));

  res.send(page("Admin", `
<h1>Admin</h1>

<form method="post" enctype="multipart/form-data"
 action="/admin/create?key=${ADMIN_KEY}&job_id=${jobId}">
<input name="expense_date" placeholder="YYYY-MM-DD" required>
<input name="supplier" placeholder="Supplier" required>
<input name="total" placeholder="Total £" required>
<input name="vat" placeholder="VAT £">
<input name="category" placeholder="Category">
<input name="notes" placeholder="Notes">
<input type="file" name="receipt" required>
<input type="file" name="jobphoto" required>
<button>Add</button>
</form>

<table>
<tr><th>Date</th><th>Supplier</th><th>Total</th><th>VAT</th><th>Receipt</th><th>Job</th></tr>
${enriched.map(r=>`
<tr>
<td>${r.expense_date}</td>
<td>${escapeHtml(r.supplier)}</td>
<td>£${penceToMoney(r.total_pence)}</td>
<td>£${penceToMoney(r.vat_pence)}</td>
<td><img src="${r.receipt}" onclick="show('${r.receipt}')"></td>
<td><img src="${r.job}" onclick="show('${r.job}')"></td>
</tr>`).join("")}
</table>
`));
});

app.post("/admin/create",
  adminGuard,
  upload.fields([{ name:"receipt" },{ name:"jobphoto" }]),
  async (req,res)=>{
    const jobId = req.query.job_id || DEFAULT_JOB_ID;

    const receiptKey = makeKey(jobId, req.files.receipt[0].originalname);
    const jobKey = makeKey(jobId, req.files.jobphoto[0].originalname);

    await supabase.storage.from("receipts")
      .upload(receiptKey, req.files.receipt[0].buffer);

    await supabase.storage.from("job_photos")
      .upload(jobKey, req.files.jobphoto[0].buffer);

    await supabase.from("expenses").insert({
      job_id: jobId,
      expense_date: req.body.expense_date,
      supplier: req.body.supplier,
      total_pence: moneyToPence(req.body.total),
      vat_pence: moneyToPence(req.body.vat),
      category: req.body.category || "",
      notes: req.body.notes || "",
      receipt_object_key: receiptKey,
      job_photo_object_key: jobKey
    });

    res.redirect(`/admin?key=${ADMIN_KEY}&job_id=${jobId}`);
  }
);

// ===== CLIENT (READ-ONLY) =====
app.get("/client", clientGuard, async (req,res)=>{
  const jobId = req.query.job_id || DEFAULT_JOB_ID;
  const rows = await listExpenses(jobId);

  const enriched = await Promise.all(rows.map(async r => ({
    ...r,
    receipt: await signedUrl("receipts", r.receipt_object_key),
    job: await signedUrl("job_photos", r.job_photo_object_key)
  })));

  res.send(page("Client", `
<h1>Client (read-only)</h1>
<a href="/client/download.csv?token=${CLIENT_TOKEN}&job_id=${jobId}">Download CSV</a>
<table>
<tr><th>Date</th><th>Supplier</th><th>Total</th><th>Receipt</th><th>Job</th></tr>
${enriched.map(r=>`
<tr>
<td>${r.expense_date}</td>
<td>${escapeHtml(r.supplier)}</td>
<td>£${penceToMoney(r.total_pence)}</td>
<td><a onclick="show('${r.receipt}')">View</a></td>
<td><a onclick="show('${r.job}')">View</a></td>
</tr>`).join("")}
</table>
`));
});

// ===== CSV DOWNLOAD =====
app.get("/client/download.csv", clientGuard, async (req,res)=>{
  const jobId = req.query.job_id || DEFAULT_JOB_ID;
  const rows = await listExpenses(jobId);

  res.setHeader("Content-Type","text/csv");
  res.setHeader("Content-Disposition","attachment; filename=expenses.csv");

  const s = stringify({ header:true, columns:[
    "expense_date","supplier","total_gbp","vat_gbp","category","notes"
  ]});

  s.pipe(res);
  rows.forEach(r=>s.write({
    expense_date:r.expense_date,
    supplier:r.supplier,
    total_gbp:penceToMoney(r.total_pence),
    vat_gbp:penceToMoney(r.vat_pence),
    category:r.category,
    notes:r.notes
  }));
  s.end();
});

app.listen(PORT, ()=>console.log("Listening on "+PORT));
