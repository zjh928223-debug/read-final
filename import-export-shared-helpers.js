(function attachImportExportSharedHelpers(global) {
  function getFirstFileFromEvent(event) {
    return event && event.target && event.target.files ? event.target.files[0] : null;
  }

  function readFileAsText(file, onText) {
    if (!file || typeof onText !== 'function') return;
    const reader = new FileReader();
    reader.onload = (evt) => {
      const text = evt && evt.target ? evt.target.result : '';
      onText(text);
    };
    reader.readAsText(file);
  }

  global.ImportExportSharedHelpers = {
    getFirstFileFromEvent,
    readFileAsText
  };
})(window);
