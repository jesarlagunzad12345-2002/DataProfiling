(function () {
  const selectAll = document.querySelector('[data-review-select-all]');
  const checkboxes = [...document.querySelectorAll('input[name="ids"][form="review-bulk-form"]')];

  if (selectAll) {
    selectAll.addEventListener('change', () => {
      checkboxes.forEach((checkbox) => {
        checkbox.checked = selectAll.checked;
      });
    });
    checkboxes.forEach((checkbox) => {
      checkbox.addEventListener('change', () => {
        selectAll.checked = checkboxes.length > 0 && checkboxes.every((item) => item.checked);
      });
    });
  }

  document.querySelectorAll('form[data-review-confirm]').forEach((form) => {
    form.addEventListener('submit', (event) => {
      const message = form.getAttribute('data-review-confirm');
      if (message && !window.confirm(message)) event.preventDefault();
    });
  });

  document.querySelectorAll('button[data-review-confirm]').forEach((button) => {
    button.addEventListener('click', (event) => {
      const message = button.getAttribute('data-review-confirm');
      if (message && !window.confirm(message)) event.preventDefault();
    });
  });

  document.querySelectorAll('form[data-review-approve]').forEach((form) => {
    form.addEventListener('submit', () => {
      const changeId = form.getAttribute('data-review-approve');
      const editForm = document.getElementById(`review-edit-${changeId}`);
      const editInput = editForm && editForm.querySelector('[name="proposedValue"]');
      if (!editInput) return;
      form.querySelector('[name="proposedValue"]').value = editInput.value;
      form.querySelector('[name="proposedValueProvided"]').value = '1';
    });
  });
})();
