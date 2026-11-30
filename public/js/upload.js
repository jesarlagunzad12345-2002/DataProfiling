(function () {
  const fileInput = document.querySelector('#workbook');
  if (!fileInput) return;

  const uploadForm = fileInput.closest('.upload-form');
  const submitButton = uploadForm && uploadForm.querySelector('[data-upload-submit]');

  fileInput.addEventListener('change', () => {
    const label = document.querySelector('[data-file-name]');
    if (label && fileInput.files.length) label.textContent = fileInput.files[0].name;
  });

  if (!uploadForm || !submitButton) return;

  const submitLabel = submitButton.querySelector('span');
  const originalLabel = submitLabel ? submitLabel.textContent : '';
  const canUpload = !submitButton.disabled;
  uploadForm.addEventListener('submit', (event) => {
    if (uploadForm.dataset.submitting === 'true') {
      event.preventDefault();
      return;
    }
    if (!fileInput.files.length) return;
    uploadForm.dataset.submitting = 'true';
    submitButton.disabled = true;
    submitButton.setAttribute('aria-busy', 'true');
    if (submitLabel) submitLabel.textContent = 'Uploading...';
  });

  window.addEventListener('pageshow', (event) => {
    if (!event.persisted || !canUpload) return;
    uploadForm.dataset.submitting = 'false';
    submitButton.disabled = false;
    submitButton.removeAttribute('aria-busy');
    if (submitLabel) submitLabel.textContent = originalLabel;
  });
})();