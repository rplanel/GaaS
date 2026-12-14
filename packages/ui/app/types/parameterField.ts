/**
 * What a parameter widget's own `UFormField` carries when the widget is the
 * whole field, as a Workflow parameter's is on the Start form. The control
 * takes the id of the nearest `UFormField` around it, so the label, its
 * required mark and the error a `UForm` reports have to be on the widget's
 * field to name the control and mark it invalid: on a field around the widget
 * they named an id no element had (R9 of !326). A tool parameter's widget is
 * handed none of them, and renders as it did.
 */
export interface ParameterFieldProps {
  /** The name a `UForm` reports this field's error at. */
  fieldName?: string
  /** Mark the label required. */
  required?: boolean
  /** Said beside the label, as "Optional" is beside an optional input's. */
  hint?: string
}
