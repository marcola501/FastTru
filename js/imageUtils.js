/**
 * Image crop & resize utility for the circular barbershop icon (RF07 / RNF05).
 * Centers a 1:1 square crop and resizes to 256x256 JPEG to avoid localStorage quota overflow.
 */

export function processAvatarFile(file, outputSize = 256) {
  return new Promise((resolve, reject) => {
    if (!file || !file.type || !file.type.startsWith('image/')) {
      reject(new Error('Selecione um arquivo de imagem válido (JPG, PNG ou WebP).'));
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
          const side = Math.min(img.naturalWidth || img.width, img.naturalHeight || img.height);
          const sx = Math.max(0, Math.floor(((img.naturalWidth || img.width) - side) / 2));
          const sy = Math.max(0, Math.floor(((img.naturalHeight || img.height) - side) / 2));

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

          const dataUrl = canvas.toDataURL('image/jpeg', 0.84);
          resolve(dataUrl);
        } catch {
          reject(new Error('Erro ao redimensionar a imagem do ícone.'));
        }
      };

      img.src = String(reader.result);
    };

    reader.readAsDataURL(file);
  });
}
