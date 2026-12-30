"use client";

import React, { useEffect, useState } from "react";
import Breadcrumb from "../../../lib/ui/molecules/Breadcrumb";
import { useHerePath, useReturnPoint } from "../../../lib/web/return-point";

interface UploadFile { name: string; url: string; mtime: number; }

export const UPLOADS_CRUMBS = [{ label: "Home", href: "/" }, { label: "Uploads" }];
export const UPLOADS_LABEL = "Uploads";

export default function UploadsApp() {
  const here = useHerePath("/my/uploads");
  useReturnPoint(here, UPLOADS_LABEL);
  const [files, setFiles] = useState<UploadFile[]>([]);
  const [uploading, setUploading] = useState(false);
  const [status, setStatus] = useState("");

  const load = async () => {
    try {
      const res = await fetch("/my/api/upload-list");
      const data = await res.json();
      if (data?.success && Array.isArray(data.files)) setFiles(data.files);
    } catch (e) {
      setStatus(String(e));
    }
  };

  useEffect(() => { load(); }, []);

  const onUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setUploading(true);
    setStatus("");
    try {
      const form = new FormData();
      form.append("file", file);
      const res = await fetch("/my/api/upload", { method: "POST", body: form });
      const data = await res.json();
      if (!res.ok || !data?.success) throw new Error(data?.error || "upload failed");
      await load();
      setStatus("Uploaded");
    } catch (err) {
      setStatus(String(err));
    } finally {
      setUploading(false);
      e.target.value = "";
    }
  };

  return (
    <div>
      <Breadcrumb items={UPLOADS_CRUMBS} returnFor={here} />
      <div className="mt-4">
        <input id="uploads-file" name="image" type="file" accept="image/*" onChange={onUpload} disabled={uploading} />
        {uploading && <span className="ml-2 text-text-muted">Uploading…</span>}
      </div>
      {status && <p className="mt-2 text-text-muted">{status}</p>}
      <div className="mt-6 grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 gap-4">
        {files.map((f) => (
          <div key={f.name} className="border border-border rounded-sm overflow-hidden">
            <img src={f.url} alt={f.name} className="w-full h-40 object-contain" />
            <p className="text-xs text-text-muted p-1 truncate">{f.name}</p>
          </div>
        ))}
      </div>
      {files.length === 0 && <p className="mt-6 text-text-muted">No uploads yet.</p>}
    </div>
  );
}
