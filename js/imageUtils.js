/**
 * Image crop & resize utility for the circular barbershop icon (RF07 / RF12 / RNF05 / Pentest V-09).
 * Enforces a 10 MB pre-read file size cap and strict raster MIME types before centered 1:1 256x256 JPEG export.
 */

export const MAX_AVATAR_FILE_BYTES = 10 * 1024 * 1024;
const ALLOWED_IMAGE_MIMES = new Set(['image/jpeg', 'image/jpg', 'image/png', 'image/webp']);

export function validateAvatarInputFile(file) {
  if (!file || typeof file !== 'object') {
    throw new Error('Selecione um arquivo de imagem válido (JPG, PNG ou WebP).');
  }
  const mime = String(file.type || '').toLowerCase();
  if (!ALLOWED_IMAGE_MIMES.has(mime)) {
    throw new Error('Formato não suportado. Envie uma imagem JPG, PNG ou WebP.');
  }
  const size = Number(file.size ?? 0);
  if (!Number.isFinite(size) || size <= 0) {
    throw new Error('O arquivo de imagem selecionado está vazio.');
  }
  if (size > MAX_AVATAR_FILE_BYTES) {
    throw new Error('A imagem excede o limite máximo de 10 MB. Escolha um arquivo menor.');
  }
}

function renderCroppedCanvas(file, outputSize = 256) {
  return new Promise((resolve, reject) => {
    try {
      validateAvatarInputFile(file);
    } catch (err) {
      reject(err);
      return;
    }

    const reader = new FileReader();
    reader.onerror = () => {
      reject(new Error('Não foi possível ler o arquivo selecionado.'));
    };

    reader.onload = () => {
      const img = new Image();
      img.onerror = () => {
        reject(new Error('O arquivo selecionado não é uma imagem compatível.'));
      };

      img.onload = () => {
        try {
          const width = img.naturalWidth || img.width;
          const height = img.naturalHeight || img.height;
          const side = Math.min(width, height);
          const sx = Math.max(0, Math.floor(width - side) / 2);
          const sy = Math.max(0, Math.floor(height - side) / 2);

          const canvas = document.createElement('canvas');
          canvas.width = outputSize;
          canvas.height = outputSize;

          const ctx = canvas.getContext('2d');
          if (!ctx) {
            reject(new Error('Não foi possível processar a imagem neste navegador.'));
            return;
          }

          ctx.imageSmoothingEnabled = true;
          ctx.imageSmoothingQuality = 'high';
          ctx.drawImage(img, sx, sy, side, side, 0, 0, outputSize, outputSize);
          resolve(canvas);
        } catch {
          reject(new Error('Erro ao redimensionar a imagem do ícone.'));
        }
      };

      img.src = String(reader.result);
    };

    reader.readAsDataURL(file);
  });
}

export async function processAvatarFile(file, outputSize = 256) {
  const canvas = await renderCroppedCanvas(file, outputSize);
  return canvas.toDataURL('image/jpeg', 0.84);
}

export async function processAvatarBlob(file, outputSize = 256) {
  const canvas = await renderCroppedCanvas(file, outputSize);
  return new Promise((resolve, reject) => {
    if (typeof canvas.toBlob === 'function') {
      canvas.toBlob(
        (blob) => {
          if (blob) {
            resolve(blob);
          } else {
            reject(new Error('Falha ao converter o ícone circular para upload.'));
          }
        },
        'image/jpeg',
        0.84
      );
      return;
    }

    try {
      const dataUrl = canvas.toDataURL('image/jpeg', 0.84);
      const base64 = dataUrl.split(',')[1] || '';
      const binary = atob(base64);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i += 1) {
        bytes[i] = binary.charCodeAt(i);
      }
      resolve(new Blob([bytes], { type: 'image/jpeg' }));
    } catch {
      reject(new Error('Falha ao preparar imagem para upload.'));
    }
  });
}
