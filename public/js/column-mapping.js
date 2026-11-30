for (const form of document.querySelectorAll('[data-column-mapping-form]')) {
  form.addEventListener('submit', () => {
    const columns = [...form.querySelectorAll('[data-mapping-column]')];
    const mappings = Array.from({ length: columns.length }, () => '');
    for (const column of columns) {
      mappings[Number(column.dataset.mappingColumn)] = column.value;
    }
    form.querySelector('[name="mappingJson"]').value = JSON.stringify(mappings);
  });
}
