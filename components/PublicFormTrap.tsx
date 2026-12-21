export function PublicFormTrap() {
  return (
    <>
      <div hidden aria-hidden="true">
        <label>Leave this field empty<input name="website_url" type="text" tabIndex={-1} autoComplete="off" /></label>
      </div>
      <noscript>Enable JavaScript to submit this form, or email the studio using the address in the footer.</noscript>
    </>
  );
}
