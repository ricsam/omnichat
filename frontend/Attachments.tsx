import { useState } from "react";
import {
  Download,
  FileText,
  FileArchive,
  Image as ImageIcon,
} from "lucide-react";
import type { Attachment } from "../shared/types";

export function FileCard({ file, by }: { file: Attachment; by?: string }) {
  const [failed, setFailed] = useState(false);
  const preview = !failed && file.previewUrl;
  const size =
    file.size < 1024 * 1024
      ? `${Math.max(1, Math.round(file.size / 1024))} KB`
      : `${(file.size / 1024 / 1024).toFixed(1)} MB`;
  const archive = /\.(zip|7z|tar|gz|rar)$/i.test(file.name);
  const pdf = /\.pdf$/i.test(file.name);
  const Icon = archive ? FileArchive : FileText;
  const image = preview && (
    <img
      alt=""
      decoding="async"
      loading="lazy"
      src={preview}
      width={file.previewWidth}
      height={file.previewHeight}
      onError={() => setFailed(true)}
    />
  );
  if (image && !by)
    return (
      <a
        className="image-card"
        href={file.url}
        download={file.name}
        title={`Download ${file.name}`}
      >
        {image}
        <span>
          <ImageIcon size={16} />
          <span className="filename">{file.name}</span> · {size}
          <Download size={16} />
        </span>
      </a>
    );
  return (
    <a
      className={`file-card ${by ? "recent-file" : ""}`}
      href={file.url}
      download={file.name}
      title={`Download ${file.name}`}
    >
      {image || (
        <span className={`file-icon ${archive ? "archive" : pdf ? "pdf" : ""}`}>
          <Icon size={22} />
        </span>
      )}
      <span className="file-info">
        <strong>{file.name}</strong>
        <small>
          {pdf && !by ? "PDF · " : ""}
          {size}
          {by ? ` · ${by}` : ""}
        </small>
      </span>
      <Download size={17} />
    </a>
  );
}
