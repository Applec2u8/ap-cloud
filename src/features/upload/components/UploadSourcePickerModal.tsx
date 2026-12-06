import React from 'react';
import { X, Images, Camera, Files, FolderArchive } from 'lucide-react';

interface UploadSourcePickerModalProps {
  onClose: () => void;
  onSelectGallery: () => void;
  onSelectCamera: () => void;
  onSelectFiles: () => void;
  onSelectFolder: () => void;
}

export const UploadSourcePickerModal: React.FC<UploadSourcePickerModalProps> = ({
  onClose,
  onSelectGallery,
  onSelectCamera,
  onSelectFiles,
  onSelectFolder,
}) => {
  return (
    <div
      className="ap-backdrop-in fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/60 backdrop-blur-sm p-2.5 sm:p-4"
      onClick={onClose}
    >
      <div
        className="ap-sheet-slide-up w-full max-w-sm rounded-2xl border border-border bg-card shadow-2xl overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="mx-auto mt-2 h-1 w-10 rounded-full bg-muted-foreground/30 sm:hidden" />
        <div className="flex items-center justify-between px-4 py-3 border-b border-border/60 bg-muted/30">
          <div>
            <h3 className="text-sm font-semibold text-foreground">เลือกวิธีอัปโหลด</h3>
            <p className="text-[11px] text-muted-foreground">เลือกจากคลังรูปภาพ กล้อง ไฟล์ หรือโฟลเดอร์</p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1.5 text-muted-foreground hover:text-foreground hover:bg-muted transition-colors"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="p-3 grid grid-cols-1 gap-2">
          <button
            type="button"
            onClick={() => {
              onClose();
              onSelectGallery();
            }}
            className="flex items-center gap-3 rounded-xl border border-border/60 bg-background hover:bg-muted/60 active:scale-[0.99] px-3.5 py-3 text-left transition-all"
          >
            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-blue-500/10 text-blue-500">
              <Images className="h-4 w-4" />
            </div>
            <div className="min-w-0">
              <p className="text-xs font-semibold text-foreground">คลังรูปภาพ / วิดีโอ</p>
              <p className="text-[11px] text-muted-foreground">ติ๊กเลือกหลายรูปจากอัลบั้มพร้อมกันได้</p>
            </div>
          </button>

          <button
            type="button"
            onClick={() => {
              onClose();
              onSelectCamera();
            }}
            className="flex items-center gap-3 rounded-xl border border-border/60 bg-background hover:bg-muted/60 active:scale-[0.99] px-3.5 py-3 text-left transition-all"
          >
            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-emerald-500/10 text-emerald-500">
              <Camera className="h-4 w-4" />
            </div>
            <div className="min-w-0">
              <p className="text-xs font-semibold text-foreground">ถ่ายรูปด้วยกล้อง</p>
              <p className="text-[11px] text-muted-foreground">เปิดกล้องเพื่อถ่ายภาพใหม่อัปโหลดทันที</p>
            </div>
          </button>

          <button
            type="button"
            onClick={() => {
              onClose();
              onSelectFiles();
            }}
            className="flex items-center gap-3 rounded-xl border border-border/60 bg-background hover:bg-muted/60 active:scale-[0.99] px-3.5 py-3 text-left transition-all"
          >
            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-purple-500/10 text-purple-500">
              <Files className="h-4 w-4" />
            </div>
            <div className="min-w-0">
              <p className="text-xs font-semibold text-foreground">เลือกไฟล์ (เครื่อง / Drive)</p>
              <p className="text-[11px] text-muted-foreground">เลือกไฟล์เดียวหรือหลายไฟล์จากตัวจัดการไฟล์</p>
            </div>
          </button>

          <button
            type="button"
            onClick={() => {
              onClose();
              onSelectFolder();
            }}
            className="flex items-center gap-3 rounded-xl border border-border/60 bg-background hover:bg-muted/60 active:scale-[0.99] px-3.5 py-3 text-left transition-all"
          >
            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-amber-500/10 text-amber-500">
              <FolderArchive className="h-4 w-4" />
            </div>
            <div className="min-w-0">
              <p className="text-xs font-semibold text-foreground">เลือกทั้งโฟลเดอร์</p>
              <p className="text-[11px] text-muted-foreground">อัปโหลดโครงสร้างโปรเจกต์ทั้งโฟลเดอร์</p>
            </div>
          </button>
        </div>
      </div>
    </div>
  );
};
