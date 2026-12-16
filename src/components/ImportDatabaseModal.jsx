import { useState, useRef } from "react";
import {
  UploadCloud,
  Database,
  CheckCircle2,
  AlertCircle,
  Loader2,
  X,
  Server,
  FileCode,
  FileArchive,
  Trash2
} from "lucide-react";
import { API, apiFetch } from "../hooks/useApi";

export default function ImportDatabaseModal({
  isOpen = true,
  activeDatabase = null,
  onClose,
  onImportSuccess
}) {
  const [selectedFile, setSelectedFile] = useState(null);
  const [targetDbName, setTargetDbName] = useState("");
  const [isDragging, setIsDragging] = useState(false);

  // Import execution state
  const [isImporting, setIsImporting] = useState(false);
  const [importStep, setImportStep] = useState("");
  const [errorMsg, setErrorMsg] = useState("");
  const [warningMsg, setWarningMsg] = useState("");
  const [successMsg, setSuccessMsg] = useState("");

  const fileInputRef = useRef(null);

  if (!isOpen) return null;

  const sanitizeName = (raw) => {
    return raw
      .replace(/\.(sql|dump|tar)$/i, "")
      .toLowerCase()
      .replace(/[^a-z0-9_]/g, "_")
      .replace(/^_+|_+$/g, "")
      .slice(0, 30);
  };

  // Single unified Upload from Computer handler (file dialog + drag-and-drop)
  const handleSelectFile = (file) => {
    if (!file) return;
    const dotIdx = file.name.lastIndexOf(".");
    const ext = dotIdx >= 0 ? file.name.slice(dotIdx).toLowerCase() : "";
    if (ext !== ".sql" && ext !== ".dump" && ext !== ".tar") {
      setErrorMsg("Invalid file format. Please select a .sql, .dump, or .tar database file.");
      return;
    }
    setErrorMsg("");

    const formatBytes = (bytes) => {
      if (!bytes || bytes === 0) return "0 B";
      const k = 1024;
      const sizes = ["B", "KB", "MB", "GB"];
      const i = Math.floor(Math.log(bytes) / Math.log(k));
      return `${parseFloat((bytes / Math.pow(k, i)).toFixed(1))} ${sizes[i]}`;
    };

    setSelectedFile({
      name: file.name,
      fileObj: file,
      sizePretty: formatBytes(file.size),
      ext,
      isDump: ext === ".dump" || ext === ".tar",
    });

    const cleanName = sanitizeName(file.name);
    setTargetDbName(cleanName || "imported_db");
  };

  const handleDrop = (e) => {
    e.preventDefault();
    setIsDragging(false);
    if (e.dataTransfer.files && e.dataTransfer.files[0]) {
      handleSelectFile(e.dataTransfer.files[0]);
    }
  };

  const handleClearSelection = () => {
    setSelectedFile(null);
    setTargetDbName("");
    setErrorMsg("");
    setWarningMsg("");
    setSuccessMsg("");
    if (fileInputRef.current) fileInputRef.current.value = "";
  };

  // Execute unified multipart upload and restore
  const handleMountSubmit = async (e) => {
    e.preventDefault();
    if (!selectedFile?.fileObj) {
      setErrorMsg("Please select or drop a database dump file to upload.");
      return;
    }

    setIsImporting(true);
    setErrorMsg("");
    setWarningMsg("");
    setSuccessMsg("");
    setImportStep("Uploading database dump file and provisioning ephemeral session...");

    try {
      const formData = new FormData();
      formData.append("dumpFile", selectedFile.fileObj);
      if (targetDbName.trim()) {
        formData.append("databaseName", targetDbName.trim());
      }

      const res = await apiFetch(`${API}/databases/upload-and-restore`, {
        method: "POST",
        body: formData,
      });

      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Failed to upload and mount database");

      setImportStep("Resetting telemetry counters & running automated workload warmup...");
      const hasWarnings = Array.isArray(data.warnings) && data.warnings.length > 0;
      if (hasWarnings) {
        setWarningMsg(data.warnings.join(" "));
      }
      setSuccessMsg(`Database "${data.database}" mounted successfully (${data.tableCount} tables).`);

      setTimeout(() => {
        onImportSuccess?.(data.database);
        if (activeDatabase && onClose) onClose();
      }, hasWarnings ? 2500 : 900);
    } catch (err) {
      setErrorMsg(err.message);
    } finally {
      setIsImporting(false);
    }
  };

  const content = (
    <div className="flex flex-col h-full bg-[#111114]">
      {/* Header */}
      <div className="flex items-center justify-between px-6 py-4 border-b border-[#232329] bg-[#111114]">
        <div className="flex items-center gap-3">
          <div className="h-8 w-8 rounded-md bg-[#18181b] border border-[#27272a] flex items-center justify-center text-[#2563eb]">
            <Database className="h-4 w-4 text-blue-500" />
          </div>
          <div>
            <h2 className="text-sm font-bold text-white tracking-tight flex items-center gap-2">
              Target Database Initialization
              <span className="text-[10px] font-mono font-medium px-2 py-0.5 rounded bg-[#18181b] text-zinc-400 border border-[#27272a]">
                Zero-History Ephemeral Mode
              </span>
            </h2>
            <p className="text-xs text-zinc-400">
              Mount a PostgreSQL database schema (.sql) or archive (.dump, .tar) directly into the PostgreSQL 16 engine.
            </p>
          </div>
        </div>

        {/* Top-right X button: ONLY visible when switching an already active database */}
        {activeDatabase !== null && onClose && (
          <button
            onClick={onClose}
            className="p-1 rounded-md text-zinc-400 hover:text-white hover:bg-[#18181b] transition"
            title="Close"
          >
            <X className="h-4 w-4" />
          </button>
        )}
      </div>

      {/* Main File Mount Interface */}
      <div className="p-6 flex-1 overflow-y-auto bg-[#09090b] space-y-5">
        
        {/* Status Alerts */}
        {errorMsg && (
          <div className="p-3 rounded-md border border-rose-900/60 bg-rose-950/30 text-rose-300 text-xs flex items-center gap-2">
            <AlertCircle className="h-4 w-4 shrink-0 text-rose-400" />
            <span>{errorMsg}</span>
          </div>
        )}

        {isImporting && (
          <div className="p-4 rounded-md border border-blue-900/60 bg-blue-950/20 text-xs space-y-2">
            <div className="flex items-center gap-2 text-blue-400 font-semibold">
              <Loader2 className="h-4 w-4 animate-spin" />
              <span>Provisioning Ephemeral Database Session...</span>
            </div>
            <p className="text-zinc-400 font-mono text-[11px] pl-6">{importStep}</p>
          </div>
        )}

        {warningMsg && (
          <div className="p-3 rounded-md border border-amber-900/60 bg-amber-950/30 text-amber-300 text-xs flex items-center gap-2 font-mono">
            <AlertCircle className="h-4 w-4 shrink-0 text-amber-400" />
            <span>{warningMsg}</span>
          </div>
        )}

        {successMsg && (
          <div className="p-3 rounded-md border border-emerald-900/60 bg-emerald-950/30 text-emerald-300 text-xs flex items-center gap-2 font-mono">
            <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-400" />
            <span>{successMsg}</span>
          </div>
        )}

        {/* Hidden File Input */}
        <input
          ref={fileInputRef}
          type="file"
          accept=".sql,.dump,.tar"
          className="hidden"
          onChange={(e) => handleSelectFile(e.target.files?.[0])}
        />

        {/* File Selection Zone: If no file selected, show clean dropzone */}
        {!selectedFile ? (
          <div
            onDragOver={(e) => { e.preventDefault(); setIsDragging(true); }}
            onDragLeave={() => setIsDragging(false)}
            onDrop={handleDrop}
            className={`border-2 border-dashed rounded-md p-8 text-center transition flex flex-col items-center justify-center gap-4 ${
              isDragging
                ? "border-blue-500 bg-blue-950/15"
                : "border-[#27272a] bg-[#111114] hover:border-zinc-600"
            }`}
          >
            <div className="h-12 w-12 rounded-full bg-[#18181b] border border-[#27272a] flex items-center justify-center text-zinc-400">
              <UploadCloud className="h-6 w-6 text-zinc-300" />
            </div>

            <div className="space-y-1">
              <p className="text-sm font-semibold text-white">
                Select a PostgreSQL database dump from your computer
              </p>
              <p className="text-xs text-zinc-400">
                Supports standard PostgreSQL scripts (<span className="text-zinc-300 font-mono">.sql</span>) or compressed archives (<span className="text-zinc-300 font-mono">.dump, .tar</span>)
              </p>
            </div>

            <div className="flex items-center justify-center pt-2">
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                disabled={isImporting}
                className="console-btn-primary px-4 py-2 text-xs inline-flex items-center gap-2 font-semibold"
              >
                <UploadCloud className="h-4 w-4 text-white" />
                <span>Upload from Computer</span>
              </button>
            </div>

            <p className="text-[11px] text-zinc-500 font-mono pt-1">
              Or drag and drop the database file directly onto this panel
            </p>
          </div>
        ) : (
          /* Active Target Card: When file is selected */
          <div className="space-y-4">
            <div className="rounded-md border border-[#232329] bg-[#111114] p-4 flex items-center justify-between gap-4">
              <div className="flex items-center gap-3 min-w-0">
                <div className="h-10 w-10 rounded-md bg-[#18181b] border border-[#27272a] flex items-center justify-center shrink-0">
                  {selectedFile.isDump ? (
                    <FileArchive className="h-5 w-5 text-amber-400" />
                  ) : (
                    <FileCode className="h-5 w-5 text-blue-400" />
                  )}
                </div>
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <span className="font-mono font-bold text-white text-sm truncate">
                      {selectedFile.name}
                    </span>
                    <span className="font-mono text-[10px] px-1.5 py-0.5 rounded bg-[#18181b] border border-[#27272a] text-zinc-300">
                      {selectedFile.sizePretty}
                    </span>
                    <span className="text-[10px] font-mono uppercase px-2 py-0.5 rounded font-semibold bg-blue-950/60 border border-blue-800 text-blue-300">
                      Ready to Upload
                    </span>
                  </div>
                  <p className="text-[11px] font-mono text-zinc-400 truncate max-w-xl mt-0.5">
                    Selected from computer · will provision isolated session database
                  </p>
                </div>
              </div>

              <button
                type="button"
                onClick={handleClearSelection}
                disabled={isImporting}
                className="p-1.5 rounded-md text-zinc-400 hover:text-rose-400 hover:bg-[#18181b] transition shrink-0"
                title="Change or remove selected file"
              >
                <Trash2 className="h-4 w-4" />
              </button>
            </div>

            {/* Target Database Configuration & Mount Form */}
            <form onSubmit={handleMountSubmit} className="space-y-4 pt-1">
              <div>
                <label className="block text-xs font-semibold text-zinc-300 mb-1">
                  Target Database Session Identifier
                </label>
                <input
                  type="text"
                  value={targetDbName}
                  onChange={(e) => setTargetDbName(e.target.value.toLowerCase().replace(/[^a-z0-9_]/g, "_"))}
                  placeholder="e.g. ecommerce"
                  className="w-full rounded-md border border-[#27272a] bg-[#111114] px-3 py-2 text-xs font-mono text-white focus:outline-none focus:border-blue-500"
                />
                <p className="text-[11px] font-mono text-zinc-500 mt-1">
                  Target session will be created as: <span className="text-blue-300 font-semibold">{targetDbName || "custom"}_session</span> (ephemeral, zero retained history)
                </p>
              </div>

              <div className="flex justify-end gap-2 pt-2 border-t border-[#232329]">
                {/* Cancel button: ONLY rendered when switching an already active database */}
                {activeDatabase !== null && onClose && (
                  <button
                    type="button"
                    onClick={onClose}
                    disabled={isImporting}
                    className="px-4 py-2 text-xs font-medium border border-[#27272a] bg-[#111114] rounded-md text-zinc-400 hover:text-white hover:bg-[#18181b] transition"
                  >
                    Cancel
                  </button>
                )}

                <button
                  type="submit"
                  disabled={!selectedFile || isImporting}
                  className="console-btn-primary px-5 py-2 text-xs inline-flex items-center gap-2 disabled:opacity-50 font-semibold"
                >
                  {isImporting ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Server className="h-3.5 w-3.5" />
                  )}
                  <span>{isImporting ? "Mounting & Warming Up..." : "Mount & Analyze Database"}</span>
                </button>
              </div>
            </form>
          </div>
        )}

      </div>
    </div>
  );

  // If in unmounted initial startup mode (no activeDatabase), render directly centered in workspace
  if (!activeDatabase) {
    return (
      <div className="w-full rounded-md border border-[#232329] bg-[#111114] shadow-2xl overflow-hidden">
        {content}
      </div>
    );
  }

  // If switching database from active dashboard, render as modal overlay
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-sm animate-in fade-in duration-150">
      <div className="max-w-2xl w-full rounded-md border border-[#232329] bg-[#111114] shadow-2xl overflow-hidden max-h-[90vh] flex flex-col">
        {content}
      </div>
    </div>
  );
}
